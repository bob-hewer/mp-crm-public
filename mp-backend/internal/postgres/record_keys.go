package postgres

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/iam"
)

const recordKeys = accountNamespace + ".record_keys"

// A pre-key installation has no api_key_store marker. Install the key repository
// under the catalog publication lock once. Retain its identity so loss of the
// credential store on a later startup cannot be mistaken for an upgrade.
func reconcileRecordKeys(ctx context.Context, tx pgx.Tx) error {
	return checkRecordKeys(ctx, tx, true)
}

func checkRecordKeys(ctx context.Context, tx pgx.Tx, migrate bool) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='api_key_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		_, err := tx.Exec(ctx, `CREATE TABLE `+recordKeys+` (
      id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
      user_id uuid UNIQUE NOT NULL REFERENCES `+accountUsers+`(id) ON DELETE CASCADE,
      digest bytea UNIQUE NOT NULL CHECK(octet_length(digest)=32),
      scopes text[] NOT NULL CHECK (scopes <@ ARRAY['records:read','records:write']::text[] AND array_position(scopes,NULL) IS NULL),
      revoked_at timestamptz);
    ALTER TABLE `+accountRegistration+` ADD COLUMN api_key_store oid;
    UPDATE `+accountRegistration+` SET api_key_store='`+recordKeys+`'::regclass::oid WHERE singleton;
    ALTER TABLE `+accountRegistration+` ALTER COLUMN api_key_store SET NOT NULL`)
		if err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(api_key_store=pg_catalog.to_regclass($1)::oid,false) FROM `+accountRegistration+` WHERE singleton`, recordKeys).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("API credential store is missing or was replaced")
	}
	// The original unnamed column check was generated as record_keys_scopes_check.
	// The catalog publication lock serializes this additive upgrade. Keep ordinary
	// record credentials unchanged, and validate all rows before replacing it.
	var current bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_catalog.pg_constraint WHERE conrelid=$1::regclass AND conname='record_keys_storage_scopes')`, recordKeys).Scan(&current); err != nil {
		return err
	}
	if !current && !migrate {
		return migrationNeeded("API key scopes")
	}
	if !current {
		_, err := tx.Exec(ctx, `ALTER TABLE `+recordKeys+` ADD CONSTRAINT record_keys_storage_scopes CHECK (scopes <@ ARRAY['records:read','records:write','storage:files:read','storage:files:write','storage:backups:read','storage:backups:write','storage:logs:read','storage:logs:write']::text[] AND array_position(scopes,NULL) IS NULL), DROP CONSTRAINT record_keys_scopes_check`)
		if err != nil {
			return err
		}
	}
	if migrate {
		if _, err := tx.Exec(ctx, `ALTER TABLE `+recordKeys+` ADD COLUMN IF NOT EXISTS generation bigint NOT NULL DEFAULT 1 CHECK(generation>0)`); err != nil {
			return err
		}
	}
	_, err := tx.Exec(ctx, `SELECT id,user_id,digest,scopes,revoked_at,generation FROM `+recordKeys+` LIMIT 0`)
	return err
}

// WithCatalog enables published role-based access to API-key administration.
// A standalone account repository retains the original administrator-only contract.
func (r *AccountRepository) WithCatalog(snapshot catalogSnapshot) *AccountRepository {
	configured := *r
	configured.catalog = snapshot
	return &configured
}

func (r *AccountRepository) requireKeyManager(ctx context.Context, tx pgx.Tx, p iam.Principal, action string) error {
	if r.catalog == nil {
		return lockAdministrator(ctx, tx, p, iam.ErrKeyForbidden)
	}
	return requireSettings(ctx, tx, r.catalog, p, "apiKeys", action, iam.ErrKeyForbidden)
}

func (r *AccountRepository) ListRecordKeys(ctx context.Context, actor iam.Principal, search string, limit, offset int) (iam.RecordKeyPage, error) {
	if limit < 1 || limit > 100 || offset < 0 || offset > 1_000_000 {
		return iam.RecordKeyPage{}, iam.ErrInvalidKeyRequest
	}
	page := iam.RecordKeyPage{Items: []iam.RecordKeyInfo{}}
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := r.requireKeyManager(ctx, tx, actor, "read"); err != nil {
			return err
		}
		// One API user is created with each key. Rotation keeps both identities
		// and the original creation date. Include revoked entries for review.
		col := schema.AttributeColumn
		rows, err := tx.Query(ctx, `SELECT k.id::text, k.user_id::text, u.`+col("name")+`, k.scopes, u.`+col("createdAt")+`, k.revoked_at
 FROM `+recordKeys+` k JOIN `+accountUsers+` u ON u.id=k.user_id
 WHERE u.`+col("userType")+`='api' AND ($1='' OR strpos(lower(u.`+col("name")+`), lower($1))>0)
 ORDER BY u.`+col("createdAt")+` DESC, k.id LIMIT $2 OFFSET $3`, search, limit+1, offset)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			if len(page.Items) == limit {
				page.More = true
				break
			}
			var item iam.RecordKeyInfo
			if err := rows.Scan(&item.ID, &item.UserID, &item.Name, &item.Scopes, &item.CreatedAt, &item.RevokedAt); err != nil {
				return err
			}
			page.Items = append(page.Items, item)
		}
		return rows.Err()
	})
	if err != nil {
		return iam.RecordKeyPage{}, err
	}
	return page, nil
}

func (r *AccountRepository) IssueRecordKey(ctx context.Context, issuer iam.Principal, name string, scopes []string) (iam.RecordKeyGrant, error) {
	name, scopes, err := iam.NormalizeKeySettings(name, scopes)
	if err != nil {
		return iam.RecordKeyGrant{}, err
	}
	token, digest := newKeySecret()
	grant := iam.RecordKeyGrant{Token: token, Scopes: scopes}
	err = pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := r.requireKeyManager(ctx, tx, issuer, "create"); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `INSERT INTO `+accountIdentities+` (id,object_key) VALUES(pg_catalog.gen_random_uuid(),'User') RETURNING id::text`).Scan(&grant.UserID); err != nil {
			return err
		}
		col := schema.AttributeColumn
		if _, err := tx.Exec(ctx, `INSERT INTO `+accountUsers+` (id,`+col("name")+","+col("userType")+","+col("createdAt")+","+col("updatedAt")+","+col("createdById")+","+col("updatedById")+`) VALUES ($1,$2,'api',now(),now(),$3,$3)`, grant.UserID, name, issuer.SubjectID); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `INSERT INTO `+recordKeys+` (user_id,digest,scopes) VALUES ($1,$2,$3) RETURNING id::text`, grant.UserID, digest[:], scopes).Scan(&grant.ID)
	})
	if err != nil {
		return iam.RecordKeyGrant{}, err
	}
	return grant, nil
}

func newKeySecret() (string, [32]byte) {
	var raw [32]byte
	rand.Read(raw[:])
	token := "mpk_" + base64.RawURLEncoding.EncodeToString(raw[:])
	digest := sha256.Sum256([]byte(token))
	return token, digest
}

// Replacing the digest in place keeps role assignments, audit references,
// subscriptions and command receipts tied to the same integration.
func (r *AccountRepository) RotateRecordKey(ctx context.Context, issuer iam.Principal, keyID string) (iam.RecordKeyGrant, error) {
	var id pgtype.UUID
	if err := id.Scan(keyID); err != nil || !id.Valid {
		return iam.RecordKeyGrant{}, iam.ErrInvalidKeyRequest
	}
	token, digest := newKeySecret()
	grant := iam.RecordKeyGrant{Token: token}
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := r.requireKeyManager(ctx, tx, issuer, "update"); err != nil {
			return err
		}
		err := tx.QueryRow(ctx, `UPDATE `+recordKeys+` k SET digest=$2,generation=generation+1
 FROM `+accountUsers+` u WHERE k.id=$1 AND k.revoked_at IS NULL AND u.id=k.user_id
 AND u.`+schema.AttributeColumn("userType")+`='api'
 RETURNING k.id::text,k.user_id::text,k.scopes`, id, digest[:]).Scan(&grant.ID, &grant.UserID, &grant.Scopes)
		if errors.Is(err, pgx.ErrNoRows) {
			return iam.ErrKeyNotFound
		}
		return err
	})
	if err != nil {
		return iam.RecordKeyGrant{}, err
	}
	return grant, nil
}

func (r *AccountRepository) RevokeRecordKey(ctx context.Context, issuer iam.Principal, keyID string) error {
	var id pgtype.UUID
	if err := id.Scan(keyID); err != nil || !id.Valid {
		return iam.ErrInvalidKeyRequest
	}
	return pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := r.requireKeyManager(ctx, tx, issuer, "update"); err != nil {
			return err
		}
		// Keep the API User and its UUID for audit references after revocation.
		tag, err := tx.Exec(ctx, `UPDATE `+recordKeys+` SET revoked_at=coalesce(revoked_at,clock_timestamp()) WHERE id=$1`, id)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return iam.ErrKeyNotFound
		}
		return nil
	})
}

func keyPrincipalQuery() string {
	return `SELECT k.id::text,u.id::text,k.scopes,k.generation FROM ` + recordKeys + ` k
 JOIN ` + accountUsers + ` u ON u.id=k.user_id
 JOIN ` + accountIdentities + ` i ON i.id=u.id AND i.object_key='User'
 WHERE k.revoked_at IS NULL AND u.` + schema.AttributeColumn("userType") + `='api' AND u.id<>$2`
}

func queryKeyPrincipal(ctx context.Context, db rowReader, stmt string, args ...any) (iam.Principal, error) {
	var p iam.Principal
	err := db.QueryRow(ctx, stmt, args...).Scan(&p.KeyID, &p.SubjectID, &p.KeyScopes, &p.KeyGeneration)
	if errors.Is(err, pgx.ErrNoRows) {
		return iam.Principal{}, iam.ErrInvalidCredential
	}
	return p, err
}

func (r *AccountRepository) AuthenticateKey(ctx context.Context, token string) (iam.Principal, error) {
	text, ok := strings.CutPrefix(token, "mpk_")
	if !ok || len(text) != base64.RawURLEncoding.EncodedLen(32) {
		return iam.Principal{}, iam.ErrInvalidCredential
	}
	if _, err := base64.RawURLEncoding.Strict().DecodeString(text); err != nil {
		return iam.Principal{}, iam.ErrInvalidCredential
	}
	digest := sha256.Sum256([]byte(token))
	return queryKeyPrincipal(ctx, r.pool, keyPrincipalQuery()+" AND k.digest=$1", digest[:], iam.SystemUserID)
}

// authorizeRecord is a transaction boundary, shared by both transports. A
// revoked credential or changed account cannot authorize the next operation.
// FOR SHARE orders in-flight record work against revoke/retype until commit.
func (t *recordTx) authorizeRecord(object, action string) error {
	var scope string
	switch action {
	case "read", "list", "read_feed":
		scope = iam.RecordReadScope
	case "create", "update", "delete", "archive", "restore", "draft", "link", "unlink", "relate", "assign", "comment", "attach":
		scope = iam.RecordWriteScope
	default:
		return records.ErrForbidden
	}
	// A previous permission in this transaction already holds the human
	// identity lock. A key still needs its live and submitted scopes checked.
	// Membership changes clear permissions, and each retry starts empty.
	if t.actor.KeyID != "" || len(t.permissions) == 0 {
		if err := authorizePrincipal(t.ctx, t.Tx, t.actor, scope); err != nil {
			return err
		}
	}
	if scope == iam.RecordWriteScope && object == "User" {
		return records.ErrForbidden
	}
	return nil
}

// Revalidate the credential in the same transaction that checks the published
// policy. A submitted key's scopes can only further restrict its live scopes.
func authorizePrincipal(ctx context.Context, tx pgx.Tx, p iam.Principal, scope string) error {
	if p.KeyID == "" {
		id, ok := humanPrincipal(p)
		if !ok {
			return iam.ErrInvalidCredential
		}
		var allowed bool
		err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM `+activeHuman+` WHERE u.id=$1 AND u.id<>$2 FOR SHARE OF u,i,c)`, id, iam.SystemUserID).Scan(&allowed)
		if err != nil {
			return err
		}
		if !allowed {
			return iam.ErrInvalidCredential
		}
	} else {
		var id, subject pgtype.UUID
		if id.Scan(p.KeyID) != nil || subject.Scan(p.SubjectID) != nil || !id.Valid || !subject.Valid {
			return iam.ErrInvalidCredential
		}
		live, err := queryKeyPrincipal(ctx, tx, keyPrincipalQuery()+" AND k.id=$1 AND u.id=$3 FOR SHARE OF k,u,i", id, iam.SystemUserID, subject)
		if err != nil {
			return err
		}
		if p.KeyGeneration != 0 && p.KeyGeneration != live.KeyGeneration {
			return iam.ErrInvalidCredential
		}
		if !slices.Contains(live.KeyScopes, scope) || !slices.Contains(p.KeyScopes, scope) {
			return records.ErrForbidden
		}
	}
	return nil
}
