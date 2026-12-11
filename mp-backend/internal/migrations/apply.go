package migrations

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// CheckTransition compares complete canonical metadata, including meanings that
// SQL storage cannot express. It runs under the same lock as the DDL.
type CheckTransition func(previous, next []byte) error

// Reconcile handles metadata-owned rows in the same transaction. The bool is
// true only when initializing a new namespace. On replay, validate durable rows.
type Reconcile func(context.Context, pgx.Tx, bool) error

// The ASCII value "mpcrmmet" scopes this transaction lock to the metadata
// migrator in the current database. Independent databases do not contend.
const lockKey int64 = 0x6d7063726d6d6574

// A true-only primary key leaves no room for an earlier revision or a second writer's receipt.
const createPublication = `CREATE TABLE mpcrm_data.publication_state (
 singleton boolean CONSTRAINT mpcrm_idx_publication PRIMARY KEY CHECK (singleton), digest text NOT NULL, definition json NOT NULL,
 model jsonb NOT NULL, catalog_fingerprint text NOT NULL
)`

type baseline struct {
	exists      bool
	digest      string
	definition  []byte
	model       Model
	fingerprint string
}

func digestOf(value []byte) string { sum := sha256.Sum256(value); return hex.EncodeToString(sum[:]) }

// These failure classes let an application distinguish a stale save or an
// incompatible candidate from damaged storage or an unavailable database.
var (
	ErrPublicationConflict = errors.New("metadata publication does not match the expected digest")
	ErrMissingPublication  = errors.New("no committed metadata publication")
	ErrInvalidModel        = errors.New("invalid proposed metadata storage")
)

func lockPublication(ctx context.Context, tx pgx.Tx) error {
	// All catalog reads and writes resolve functions and operators in the server catalog.
	if _, err := tx.Exec(ctx, "SET LOCAL search_path TO pg_catalog, pg_temp"); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, "SELECT pg_catalog.pg_advisory_xact_lock($1)", lockKey)
	return err
}

func loadBaseline(ctx context.Context, tx pgx.Tx, writing bool) (baseline, error) {
	var state baseline
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_catalog.pg_namespace WHERE nspname=$1)`, Namespace).Scan(&state.exists); err != nil {
		return state, err
	}
	if !state.exists {
		state.model = Model{Tables: map[string]map[string]string{}}
		return state, nil
	}
	// An existing namespace without an intact singleton is never a first install.
	lock := "LOCK TABLE ONLY mpcrm_data.publication_state IN ACCESS SHARE MODE"
	if writing {
		lock = "LOCK TABLE ONLY mpcrm_data.publication_state IN SHARE ROW EXCLUSIVE MODE"
	}
	if _, err := tx.Exec(ctx, lock); err != nil {
		return state, fmt.Errorf("cannot lock metadata publication state: %w", err)
	}
	if err := verifyPublicationTable(ctx, tx); err != nil {
		return state, err
	}
	rows, err := tx.Query(ctx, `SELECT singleton,digest,definition::text,model::text,catalog_fingerprint FROM mpcrm_data.publication_state`)
	if err != nil {
		return state, err
	}
	var rawModel []byte
	var singleton bool
	count, err := pgx.ForEachRow(rows, []any{&singleton, &state.digest, &state.definition, &rawModel, &state.fingerprint}, func() error { return nil })
	if err != nil {
		return state, err
	}
	if count.RowsAffected() != 1 || !singleton || digestOf(state.definition) != state.digest {
		return state, errors.New("metadata publication state must contain one valid current definition")
	}
	state.model, err = decodeModel(rawModel)
	if err != nil {
		return state, fmt.Errorf("invalid stored model: %w", err)
	}
	actual, err := verifyCatalog(ctx, tx, state.model)
	if err != nil {
		return state, err
	}
	if actual != state.fingerprint {
		return state, errors.New("accepted metadata storage was replaced")
	}
	return state, nil
}

// CurrentPublication reads a verified, committed digest for recovery. A database
// with no metadata namespace has no publication and is left untouched.
func CurrentPublication(ctx context.Context, pool *pgxpool.Pool) (string, error) {
	if pool == nil {
		return "", errors.New("metadata publication requires a PostgreSQL pool")
	}
	var digest string
	err := pgx.BeginTxFunc(ctx, pool, pgx.TxOptions{IsoLevel: pgx.ReadCommitted, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if err := lockPublication(ctx, tx); err != nil {
			return err
		}
		state, err := loadBaseline(ctx, tx, false)
		if err == nil {
			digest = state.digest
		}
		return err
	})
	if err != nil {
		return "", err
	}
	return digest, nil
}

// encoding/json also accepts case-insensitive struct keys and decodes null to a
// nil map. Receipts must use exactly the vocabulary written by this migrator.
func decodeModel(data []byte) (Model, error) {
	var model Model
	var members map[string]json.RawMessage
	if err := json.Unmarshal(data, &members); err != nil {
		return model, err
	}
	fields := map[string]any{"version": &model.Version, "indexes": &model.Indexes, "tables": &model.Tables, "references": &model.References, "required": &model.Required, "unique": &model.Unique}
	for _, key := range sortedKeys(members) {
		destination, ok := fields[key]
		if !ok {
			return model, fmt.Errorf("unknown storage property %q", key)
		}
		if bytes.Equal(members[key], []byte("null")) {
			return model, fmt.Errorf("null storage property %q", key)
		}
		if err := json.Unmarshal(members[key], destination); err != nil {
			return model, err
		}
	}
	return model, model.validate()
}

// A compiler upgrade with identical effective definitions can only relax
// physical requiredness and introduce lookup indexes. Every table, column,
// reference and unique key must still match the accepted physical model.
func compatibleProjectionUpgrade(before, after Model) bool {
	for table, cols := range after.Required {
		old := requiredSet(before.Required[table])
		for _, col := range cols {
			if !old[col] {
				return false
			}
		}
	}
	before.Version, before.Required, before.Indexes = after.Version, after.Required, after.Indexes
	a, _ := json.Marshal(before)
	b, _ := json.Marshal(after)
	return bytes.Equal(a, b)
}

// Apply verifies the accepted schema even on replay. The accepted definition,
// its DDL and reconciled CRM rows always commit or roll back together.
func Apply(ctx context.Context, pool *pgxpool.Pool, model Model, definition []byte, check CheckTransition, reconcile Reconcile) (string, error) {
	return ApplyExpected(ctx, pool, model, definition, check, reconcile, "")
}

// ApplyExpected compares a nonempty expected digest under the same advisory
// lock as reconciliation and publication, even for an otherwise exact replay.
func ApplyExpected(ctx context.Context, pool *pgxpool.Pool, model Model, definition []byte, check CheckTransition, reconcile Reconcile, expected string) (string, error) {
	if pool == nil {
		return "", errors.New("metadata migration requires a PostgreSQL pool")
	}
	if !json.Valid(definition) {
		return "", fmt.Errorf("%w: definition is not valid JSON", ErrInvalidModel)
	}
	if err := model.validate(); err != nil {
		return "", fmt.Errorf("%w: %w", ErrInvalidModel, err)
	}
	digest := digestOf(definition)
	err := pgx.BeginTxFunc(ctx, pool, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		// At read committed the baseline snapshot is obtained after waiting for the lock.
		if err := lockPublication(ctx, tx); err != nil {
			return err
		}
		previous, err := loadBaseline(ctx, tx, true)
		if err != nil {
			return err
		}
		if expected != "" && previous.digest != expected {
			if !previous.exists {
				return errors.Join(ErrPublicationConflict, ErrMissingPublication)
			}
			return ErrPublicationConflict
		}
		upgrading := previous.exists && previous.model.Version == 0 && model.Version == RelationIndexVersion
		if previous.model.Version > model.Version {
			return errors.New("metadata storage projection downgrade requires an explicit migration")
		}
		if upgrading && previous.digest == digest && !compatibleProjectionUpgrade(previous.model, model) {
			return errors.New("unchanged metadata produced incompatible physical bindings")
		}
		initialModel := previous.model
		if upgrading {
			initialModel, err = adoptMembershipIndexes(ctx, tx, initialModel)
			if err != nil {
				return err
			}
		}
		steps, err := plan(initialModel, model)
		if err != nil {
			return fmt.Errorf("%w: %w", ErrInvalidModel, err)
		}
		first := !previous.exists
		if first {
			if _, err := tx.Exec(ctx, "CREATE SCHEMA mpcrm_data"); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, createPublication); err != nil {
				return err
			}
		} else if previous.digest == digest {
			if len(steps) != 0 && !upgrading {
				return errors.New("unchanged metadata produced a different storage model")
			}
		} else {
			if check == nil {
				return errors.New("changed metadata requires a semantic transition check")
			}
			if err := check(previous.definition, definition); err != nil {
				return err
			}
		}
		for _, sql := range steps {
			if _, err := tx.Exec(ctx, sql); err != nil {
				// NULLs, duplicates and index tuple size limits can prevent imposing a
				// requested constraint on the accepted rows. Do not repair those rows.
				var cause *pgconn.PgError
				if errors.As(err, &cause) {
					switch cause.Code {
					case "23502", "23505", "54000":
						return fmt.Errorf("%w: %w", ErrInvalidModel, err)
					}
				}
				return fmt.Errorf("apply metadata DDL: %w", err)
			}
		}
		if reconcile != nil {
			if err := reconcile(ctx, tx, first); err != nil {
				return err
			}
		}
		if !first && previous.digest == digest && !upgrading {
			return nil
		}
		fingerprint, err := verifyCatalog(ctx, tx, model)
		if err != nil {
			return err
		}
		encoded, err := json.Marshal(model)
		if err != nil {
			return err
		}
		sql := `UPDATE mpcrm_data.publication_state SET digest=$1,definition=$2::json,model=$3::jsonb,catalog_fingerprint=$4 WHERE singleton`
		if first {
			sql = `INSERT INTO mpcrm_data.publication_state(singleton,digest,definition,model,catalog_fingerprint) VALUES(true,$1,$2::json,$3::jsonb,$4)`
		}
		tag, err := tx.Exec(ctx, sql, digest, string(definition), string(encoded), fingerprint)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return errors.New("metadata publication state was not saved")
		}
		return nil
	})
	if err != nil {
		return "", fmt.Errorf("metadata migration: %w", err)
	}
	return digest, nil
}
