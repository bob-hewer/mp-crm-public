package migrations

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/schema"
)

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
	model       schema.Model
	fingerprint string
}

// UniqueConstraintError identifies the requested unique constraint whose
// addition failed, including errors where PostgreSQL omits ConstraintName.
type UniqueConstraintError struct {
	Table, Constraint, SQLState string
	Err                         error
}

func (e *UniqueConstraintError) Error() string { return e.Err.Error() }
func (e *UniqueConstraintError) Unwrap() error { return e.Err }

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
		state.model = schema.Model{Tables: map[string]map[string]string{}}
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
	state.model, err = schema.DecodeModel(rawModel)
	if err != nil {
		return state, fmt.Errorf("invalid stored model: %w", err)
	}
	physical, err := state.model.Expanded()
	if err != nil {
		return state, err
	}
	actual, err := verifyCatalog(ctx, tx, physical)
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

// checkProjection keeps migration detection and application aligned, including
// retained bindings and the semantic checks that precede physical planning.
func (previous baseline) checkProjection(model *schema.Model, definition []byte, digest string, check func([]byte, []byte) error) error {
	model.Retired = previous.model.Retired
	if err := model.CheckRetired(definition); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidModel, err)
	}
	upgrading := previous.exists && previous.model.Version < model.Version
	if previous.model.Version > model.Version {
		return errors.New("metadata storage projection downgrade requires an explicit migration")
	}
	if upgrading && previous.digest == digest && !schema.CompatibleProjectionUpgrade(previous.model, *model) {
		return errors.New("unchanged metadata produced incompatible physical bindings")
	}
	// Check the accepted definition before the physical plan can reject
	// the same edit without its authored field and property address.
	if previous.exists && previous.digest != digest {
		if check == nil {
			return errors.New("changed metadata requires a semantic transition check")
		}
		return check(previous.definition, definition)
	}
	return nil
}

// Executor applies schema publications to one PostgreSQL database. Reconcile
// participates in the same transaction before the accepted digest is updated.
type Executor struct {
	// ReconcileACL is supplied only for a proven single-object permission
	// edit relative to Expected. A pending stage or upgrade still needs Apply's
	// full transition, cleanup and reconciliation.
	ReconcileACL     func(context.Context, pgx.Tx) error
	Purge            *metadata.PurgeTarget
	BeforePurge      VerifyPurge
	Pool             *pgxpool.Pool
	Reconcile        Reconcile
	Prepared         *schema.Stage
	BeforeActivation func(context.Context, pgx.Tx) error
}

func (e Executor) Apply(ctx context.Context, p schema.Publication) (string, error) {
	pool, reconcile := e.Pool, e.Reconcile
	model, definition, check, expected := p.Model, p.Definition, p.CheckTransition, p.Expected
	if pool == nil {
		return "", errors.New("metadata migration requires a PostgreSQL pool")
	}
	if !json.Valid(definition) {
		return "", fmt.Errorf("%w: definition is not valid JSON", ErrInvalidModel)
	}
	if err := model.Validate(); err != nil {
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
		if e.ReconcileACL != nil && expected != "" && previous.model.Stage == nil &&
			previous.model.Version == model.Version && e.Prepared == nil && e.Purge == nil {
			// loadBaseline has already locked and verified the physical tables.
			// Nothing may move, including a retained column or archived binding.
			model.Retired = previous.model.Retired
			model.RetainArchivedColumns(previous.model)
			steps, err := plan(previous.model, model)
			if err != nil || len(steps) != 0 {
				return errors.New("permission change produced a different storage model")
			}
			if err := e.ReconcileACL(ctx, tx); err != nil {
				return err
			}
			if digest == expected {
				return nil
			}
			tag, err := tx.Exec(ctx, "UPDATE mpcrm_data.publication_state SET digest=$1,definition=$2::json WHERE singleton", digest, string(definition))
			if err != nil {
				return err
			}
			if tag.RowsAffected() != 1 {
				return errors.New("metadata publication state was not saved")
			}
			return nil
		}
		if e.Purge != nil {
			if expected == "" || digest == expected || previous.model.Version != model.Version || p.PrepareColumns == nil || check == nil {
				return ErrInvalidModel
			}
			if err := e.purgeArchive(ctx, tx, &previous, definition); err != nil {
				return err
			}
		}
		upgrades, err := previous.prepareFactoryUpgrades(p, digest)
		if err != nil {
			return err
		}
		if err := previous.checkProjection(&model, p.Definition, digest, check); err != nil {
			return err
		}
		upgrading := previous.exists && previous.model.Version < model.Version
		if err := e.settleStage(ctx, tx, &previous, model, digest); err != nil {
			return err
		}
		initialModel := previous.model
		if upgrading && initialModel.Version < schema.RelationIndexVersion {
			initialModel, err = adoptMembershipIndexes(ctx, tx, initialModel)
			if err != nil {
				return err
			}
		}
		var renames []schema.ColumnRename
		if p.PrepareColumns != nil {
			renames, err = p.PrepareColumns(initialModel, previous.definition, model)
			if err != nil {
				return fmt.Errorf("%w: %w", ErrInvalidModel, err)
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
		}
		if upgrades.taskDescription {
			if err := convertTaskDescriptions(ctx, tx); err != nil {
				return fmt.Errorf("convert Task.description: %w", err)
			}
		}
		for _, table := range upgrades.tags.Drop {
			if err := dropEmpty(ctx, tx, table, ""); err != nil {
				return err
			}
		}
		// Move the entire old column, including NULLs, before adding its
		// replacement. Reconciliation and the new receipt commit with both.
		for _, rename := range append(renames, upgrades.tags.Renames...) {
			sql := "ALTER TABLE " + qualified(rename.Table) + " RENAME COLUMN " + quoted(rename.From) + " TO " + quoted(rename.To)
			if _, err := tx.Exec(ctx, sql); err != nil {
				return fmt.Errorf("rename stored column: %w", err)
			}
		}
		var hasLifecycle bool
		if upgrading && model.Version >= schema.ActiveUniqueVersion {
			if err := tx.QueryRow(ctx, `SELECT pg_catalog.to_regclass('mpcrm_records.lifecycle') IS NOT NULL`).Scan(&hasLifecycle); err != nil {
				return err
			}
		}
		for _, step := range steps {
			if step.needsLifecycle && !hasLifecycle {
				continue
			}
			if _, err := tx.Exec(ctx, step.sql); err != nil {
				// NULLs, duplicates and index tuple size limits can prevent imposing a
				// requested constraint on the accepted rows. Do not repair those rows.
				var cause *pgconn.PgError
				if errors.As(err, &cause) {
					switch cause.Code {
					case "23502", "23505", "54000":
						if step.constraint != "" && cause.Code != "23502" {
							err = &UniqueConstraintError{Table: step.table, Constraint: step.constraint, SQLState: cause.Code, Err: err}
						}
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
