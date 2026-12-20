// Package storagepg persists storage configuration, file placement and repair work.
package storagepg

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/core/storage"
)

// FileStore persists metadata and the repair queue independently of blob storage.
type FileStore struct {
	rules            storage.ConfigRules
	catalog          func() *metadata.Catalog
	settingsReadOnly bool
	db               Database
	cipher           cipher.AEAD
}

var _ storage.Repository = (*FileStore)(nil)

// Namespace is excluded from application search paths. All storage SQL names are qualified.
const Namespace = "mpcrm_filestore"

const fileStoreSchema = `CREATE SCHEMA mpcrm_filestore;
 CREATE TABLE mpcrm_filestore.connections (
   id text PRIMARY KEY, name text NOT NULL, type text NOT NULL,
   destination text NOT NULL UNIQUE, config bytea NOT NULL, oauth boolean NOT NULL DEFAULT false);
 CREATE TABLE mpcrm_filestore.assignments (
   purpose text PRIMARY KEY CHECK (purpose IN ('files','backups','logs')),
   primary_id text NOT NULL REFERENCES mpcrm_filestore.connections,
   replica_id text REFERENCES mpcrm_filestore.connections, CHECK(primary_id <> replica_id));
 CREATE TABLE mpcrm_filestore.files (
   id uuid PRIMARY KEY, purpose text NOT NULL REFERENCES mpcrm_filestore.assignments,
   size bigint NOT NULL CHECK(size>=0), sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
   primary_id text NOT NULL REFERENCES mpcrm_filestore.connections,
   replica_id text REFERENCES mpcrm_filestore.connections,
   primary_ready boolean NOT NULL, replica_ready boolean NOT NULL,
   blob_key text NOT NULL DEFAULT '', folder_id uuid,
   CHECK(primary_id <> replica_id), CHECK(replica_id IS NOT NULL OR NOT replica_ready));
 CREATE INDEX files_by_primary ON mpcrm_filestore.files(primary_id);
 CREATE INDEX files_by_replica ON mpcrm_filestore.files(replica_id) WHERE replica_id IS NOT NULL;
 CREATE TABLE mpcrm_filestore.incidents (
   purpose text NOT NULL REFERENCES mpcrm_filestore.assignments,
   target_id text NOT NULL REFERENCES mpcrm_filestore.connections,
   first_failure timestamptz NOT NULL DEFAULT clock_timestamp(), warned boolean NOT NULL DEFAULT false,
   warning_token text, warning_until timestamptz,
   CHECK ((warning_token IS NULL) = (warning_until IS NULL)),
   PRIMARY KEY(purpose,target_id));
 CREATE INDEX incidents_by_age ON mpcrm_filestore.incidents(first_failure,purpose,target_id) WHERE NOT warned;
 CREATE TABLE mpcrm_filestore.repairs (
   file_id uuid NOT NULL REFERENCES mpcrm_filestore.files, target_id text NOT NULL, purpose text NOT NULL,
   job_id uuid NOT NULL UNIQUE,
   PRIMARY KEY(file_id,target_id), FOREIGN KEY(purpose,target_id) REFERENCES mpcrm_filestore.incidents);
 CREATE INDEX repairs_by_incident ON mpcrm_filestore.repairs(purpose,target_id);`

// ErrMigrationRequired signals that an explicit installation or upgrade is needed.
var ErrMigrationRequired = errors.New("file storage migration required")

// Load checks the database in a read-only transaction before serving requests.
func Load(ctx context.Context, pool Database, key []byte, rules storage.ConfigRules) (*FileStore, error) {
	return open(ctx, pool, key, rules, false)
}

// Open installs defaults only on first initialization. Checking the sealed
// local connection also catches a changed installation key before any new writes.
func Open(ctx context.Context, pool Database, key []byte, rules storage.ConfigRules) (*FileStore, error) {
	return open(ctx, pool, key, rules, true)
}

func open(ctx context.Context, pool Database, key []byte, rules storage.ConfigRules, migrate bool) (*FileStore, error) {
	if pool == nil || rules == nil {
		return nil, errors.New("file storage requires a database and configuration rules")
	}
	if len(key) != 32 {
		return nil, errors.New("file storage requires a 32-byte installation key")
	}
	// Every installation starts with a local assignment. Detect an incomplete
	// registry before publishing an unusable built-in connection.
	local := storage.Config{Type: "local"}
	if err := rules.Validate(local); err != nil || rules.Destination(local) == "" {
		return nil, errors.New("file storage requires the built-in local adapter")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return nil, err
	}
	r := &FileStore{db: pool, cipher: aead, rules: rules}
	err = r.db.Transaction(ctx, func(tx Transaction) error {
		if !migrate {
			if _, err := tx.Exec(ctx, `SET TRANSACTION READ ONLY`); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `SET LOCAL search_path=pg_catalog; SELECT pg_advisory_xact_lock(hashtextextended('mpcrm_filestore.schema',0))`); err != nil {
			return err
		}
		var installed bool
		if err := tx.QueryRow(ctx, `SELECT to_regnamespace('mpcrm_filestore') IS NOT NULL`).Scan(&installed); err != nil {
			return err
		}
		if !installed {
			if !migrate {
				return ErrMigrationRequired
			}
			if _, err := tx.Exec(ctx, fileStoreSchema); err != nil {
				return err
			}
			if err := installPendingUploads(ctx, tx); err != nil {
				return err
			}
			sealed, err := r.seal("local", local)
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, `INSERT INTO mpcrm_filestore.connections(id,name,type,destination,config) VALUES('local','Local','local',$1,$2)`, rules.Destination(local), sealed); err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `INSERT INTO mpcrm_filestore.assignments(purpose,primary_id) VALUES('files','local'),('backups','local'),('logs','local')`)
			return err
		}
		c, err := r.scanConnection(tx.QueryRow(ctx, connectionSelect+` WHERE id='local'`))
		if err != nil {
			return err
		}
		if c.Config.Type != "local" || c.Config.Root != "" {
			return errors.New("invalid built-in storage connection")
		}
		// Refuse to reseed a partial existing schema. Missing destinations or files
		// represent lost data and require operator recovery.
		var ok, hasBlobKey, hasFolderID, hasPending, hasOAuth bool
		if err := tx.QueryRow(ctx, `SELECT count(*)=3 AND to_regclass('mpcrm_filestore.files') IS NOT NULL
 AND to_regclass('mpcrm_filestore.repairs') IS NOT NULL AND to_regclass('mpcrm_filestore.incidents') IS NOT NULL,
 EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass('mpcrm_filestore.files') AND attname='blob_key' AND NOT attisdropped),
 EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass('mpcrm_filestore.files') AND attname='folder_id' AND NOT attisdropped),
 to_regclass('mpcrm_filestore.pending_uploads') IS NOT NULL,
 EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass('mpcrm_filestore.connections') AND attname='oauth' AND NOT attisdropped)
 FROM mpcrm_filestore.assignments`).Scan(&ok, &hasBlobKey, &hasFolderID, &hasPending, &hasOAuth); err != nil {
			return err
		}
		if !ok {
			return errors.New("incomplete file storage database")
		}
		if hasPending {
			if _, err := tx.Exec(ctx, `SELECT id,primary_id,replica_id FROM mpcrm_filestore.pending_uploads LIMIT 0`); err != nil {
				return err
			}
		}
		if err := checkRepairJobs(ctx, tx, migrate); err != nil {
			return err
		}
		if !migrate && (!hasBlobKey || !hasFolderID || !hasPending || !hasOAuth) {
			return ErrMigrationRequired
		}
		if !hasOAuth {
			if _, err := tx.Exec(ctx, `ALTER TABLE mpcrm_filestore.connections ADD COLUMN oauth boolean NOT NULL DEFAULT false`); err != nil {
				return err
			}
		}
		// An empty key keeps existing objects and pending repairs at purpose/UUID.
		if !hasBlobKey {
			if _, err := tx.Exec(ctx, `ALTER TABLE mpcrm_filestore.files ADD COLUMN blob_key text NOT NULL DEFAULT ''`); err != nil {
				return err
			}
		}
		if !hasFolderID {
			if _, err := tx.Exec(ctx, `ALTER TABLE mpcrm_filestore.files ADD COLUMN folder_id uuid`); err != nil {
				return err
			}
		}
		if !hasPending {
			return installPendingUploads(ctx, tx)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return r, nil
}

// An administrator can reassign a purpose during a transfer. Keep the
// original connections pinned until a file row or a successful cleanup
// takes over, including when both remote writes report failure.
func installPendingUploads(ctx context.Context, tx Transaction) error {
	_, err := tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS mpcrm_filestore.pending_uploads(
	  id uuid PRIMARY KEY,
	  primary_id text NOT NULL REFERENCES mpcrm_filestore.connections,
	  replica_id text REFERENCES mpcrm_filestore.connections)`)
	return err
}

func (s *FileStore) seal(id string, c storage.Config) ([]byte, error) {
	raw, err := json.Marshal(c)
	if err != nil {
		return nil, err
	}
	return s.cipher.Seal(nil, nil, raw, []byte("mpcrm-filestore/1/"+id)), nil
}

const connectionSelect = `SELECT id,name,type,config FROM mpcrm_filestore.connections`

func (s *FileStore) scanConnection(row Row) (storage.Connection, error) {
	var c storage.Connection
	var sealed []byte
	if err := row.Scan(&c.ID, &c.Name, &c.Type, &sealed); err != nil {
		return c, fileStoreError(err)
	}
	raw, err := s.cipher.Open(nil, nil, sealed, []byte("mpcrm-filestore/1/"+c.ID))
	if err != nil || json.Unmarshal(raw, &c.Config) != nil || c.Config.Type != c.Type {
		return storage.Connection{}, errors.New("cannot decrypt stored file connection")
	}
	c.OAuth = c.Config.OAuth
	return c, nil
}
func fileStoreError(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return storage.ErrNotFound
	}
	var pe interface{ SQLState() string }
	if errors.As(err, &pe) {
		switch pe.SQLState() {
		case "23505":
			return storage.ErrConflict
		case "23503":
			return storage.ErrNotFound
		case "23514", "22P02":
			return storage.ErrInvalid
		}
	}
	return err
}

func (s *FileStore) GetConnection(ctx context.Context, id string) (storage.Connection, error) {
	return s.scanConnection(s.db.QueryRow(ctx, connectionSelect+` WHERE id=$1`, id))
}
func (s *FileStore) ListConnections(ctx context.Context) ([]storage.Connection, error) {
	rows, err := s.db.Query(ctx, `SELECT id,name,type,oauth FROM mpcrm_filestore.connections ORDER BY name,id`)
	if err != nil {
		return nil, err
	}
	return collect(rows, func(row Row) (storage.Connection, error) {
		var c storage.Connection
		err := row.Scan(&c.ID, &c.Name, &c.Type, &c.OAuth)
		return c, err
	})
}
func (s *FileStore) CreateConnection(ctx context.Context, name string, c storage.Config) (storage.Connection, error) {
	if s.settingsReadOnly {
		return storage.Connection{}, access.ErrForbidden
	}
	name = strings.TrimSpace(name)
	if name == "" || len(name) > 128 || !utf8.ValidString(name) || strings.IndexFunc(name, unicode.IsControl) >= 0 || s.rules.Validate(c) != nil {
		return storage.Connection{}, storage.ErrInvalid
	}
	ref := storage.Connection{ID: identity.New(), Name: name, Type: c.Type, OAuth: c.OAuth}
	sealed, err := s.seal(ref.ID, c)
	if err != nil {
		return storage.Connection{}, err
	}
	_, err = s.db.Exec(ctx, `INSERT INTO mpcrm_filestore.connections(id,name,type,destination,config,oauth) VALUES($1,$2,$3,$4,$5,$6)`, ref.ID, name, c.Type, s.rules.Destination(c), sealed, c.OAuth)
	if err != nil {
		return storage.Connection{}, fileStoreError(err)
	}
	return ref, nil
}
func (s *FileStore) RotateConnection(ctx context.Context, id string, c storage.Config) error {
	if s.settingsReadOnly {
		return access.ErrForbidden
	}
	if id == "local" {
		return storage.ErrConflict
	}
	if s.rules.Validate(c) != nil {
		return storage.ErrInvalid
	}
	return s.db.Transaction(ctx, func(tx Transaction) error {
		old, err := s.scanConnection(tx.QueryRow(ctx, connectionSelect+` WHERE id=$1 FOR NO KEY UPDATE`, id))
		if err != nil {
			return err
		}
		if !s.rules.SameCredentialTarget(old.Config, c) {
			return storage.ErrConflict
		}
		sealed, err := s.seal(id, c)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE mpcrm_filestore.connections SET config=$2, oauth=$3 WHERE id=$1`, id, sealed, c.OAuth)
		return err
	})
}
func (s *FileStore) DeleteConnection(ctx context.Context, id string) error {
	if s.settingsReadOnly {
		return access.ErrForbidden
	}
	if id == "local" {
		return storage.ErrConflict
	}
	tag, err := s.db.Exec(ctx, `DELETE FROM mpcrm_filestore.connections WHERE id=$1`, id)
	var pe interface{ SQLState() string }
	if errors.As(err, &pe) && pe.SQLState() == "23503" {
		return storage.ErrConflict
	}
	if err != nil {
		return err
	}
	if tag != 1 {
		return storage.ErrNotFound
	}
	return nil
}

const selectAssignment = `SELECT purpose,primary_id,coalesce(replica_id,'') FROM mpcrm_filestore.assignments`

func (s *FileStore) GetAssignment(ctx context.Context, purpose string) (storage.Assignment, error) {
	var a storage.Assignment
	if !storage.ValidPurpose(purpose) {
		return a, storage.ErrInvalid
	}
	err := s.db.QueryRow(ctx, selectAssignment+` WHERE purpose=$1`, purpose).Scan(&a.Purpose, &a.PrimaryID, &a.ReplicaID)
	return a, fileStoreError(err)
}
func (s *FileStore) ListAssignments(ctx context.Context) ([]storage.Assignment, error) {
	rows, err := s.db.Query(ctx, selectAssignment+` ORDER BY purpose`)
	if err != nil {
		return nil, err
	}
	return collect(rows, func(row Row) (storage.Assignment, error) {
		var a storage.Assignment
		err := row.Scan(&a.Purpose, &a.PrimaryID, &a.ReplicaID)
		return a, err
	})
}
func (s *FileStore) SetAssignment(ctx context.Context, a storage.Assignment) error {
	if s.settingsReadOnly {
		return access.ErrForbidden
	}
	if !storage.ValidPurpose(a.Purpose) || a.PrimaryID == "" || a.PrimaryID == a.ReplicaID {
		return storage.ErrInvalid
	}
	tag, err := s.db.Exec(ctx, `UPDATE mpcrm_filestore.assignments SET primary_id=$2,replica_id=nullif($3,'') WHERE purpose=$1`, a.Purpose, a.PrimaryID, a.ReplicaID)
	if err != nil {
		return fileStoreError(err)
	}
	if tag != 1 {
		return storage.ErrNotFound
	}
	return nil
}

// WithCatalog binds administrative access to the metadata managed by this instance.
func (s *FileStore) WithCatalog(snapshot func() *metadata.Catalog) *FileStore {
	configured := *s
	configured.catalog = snapshot
	return &configured
}

// WithSettingsAccess protects the permission check and concrete operation in
// one transaction. A read grant cannot be used to call catalog mutations.
func (s *FileStore) WithSettingsAccess(ctx context.Context, p access.Principal, action string, fn func(storage.Administration) error) error {
	if fn == nil {
		return storage.ErrInvalid
	}
	if action != "read" && action != "update" {
		return access.ErrForbidden
	}
	return s.db.Transaction(ctx, func(tx Transaction) error {
		if err := tx.RequireSettings(ctx, s.catalog, p, action); err != nil {
			return err
		}
		scoped := *s
		scoped.db = tx
		scoped.settingsReadOnly = action == "read"
		return fn(&scoped)
	})
}

// Prepare verifies a proposed configuration before an administrator transaction
// is opened. Credential verification can require a network request.
func (s *FileStore) Prepare(ctx context.Context, c storage.Config) (storage.Config, error) {
	return s.rules.Prepare(ctx, c)
}
