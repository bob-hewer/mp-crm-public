package postgres

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"mpcrm/internal/iam"
)

const sessionTableColumns = `(
 digest text PRIMARY KEY CHECK (digest ~ '^[0-9a-f]{64}$'),
 subject_id text NOT NULL CHECK (subject_id <> ''),
 csrf_token text NOT NULL CHECK (csrf_token <> ''),
 created_at timestamptz NOT NULL,
 last_seen_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL,
 lifetime_ns bigint NOT NULL CHECK (lifetime_ns > 0),
 sliding boolean NOT NULL,
 revoked_at timestamptz,
 ip text NOT NULL,
 user_agent text NOT NULL,
 CHECK (expires_at > created_at),
 CHECK (last_seen_at >= created_at)
)`

func lost(detail string) error {
	return fmt.Errorf("%w: %s", iam.ErrSessionDataLoss, detail)
}
func auxiliary(detail string) error { return fmt.Errorf("%w: %s", iam.ErrSessionIntegrity, detail) }

// Preserve cancellation, transport failures and normal constraint violations.
// Only structural/integrity errors can invalidate the entire session baseline.
func sessionStoreError(err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "42P01", "42703", "42804", "42809", "3F000", "XX001", "XX002":
			return errors.Join(lost("invalid session storage"), err)
		case "42883":
			return errors.Join(auxiliary("session storage function is missing"), err)
		}
	}
	var scanErr pgx.ScanArgError
	if errors.As(err, &scanErr) {
		return errors.Join(lost("invalid session storage row"), err)
	}
	return err
}

type guardRecord struct {
	id    string
	oid   uint32
	shape string
}

func (r *SessionRepository) ExpectIdentity(id string) { r.expectedID = id }

// The guard has no database dependency on the session relation. It survives DROP
// TABLE, including CASCADE, so CREATE TABLE with the same name cannot pass.
const createGuard = `CREATE TABLE mpcrm_session_guard (
 singleton boolean PRIMARY KEY CHECK(singleton),
 identity uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
 table_oid oid NOT NULL, shape text NOT NULL
)`

func (r *SessionRepository) readGuard(ctx context.Context, tx pgx.Tx) (guardRecord, error) {
	var g guardRecord
	err := tx.QueryRow(ctx, `SELECT identity::text, table_oid, shape FROM mpcrm_session_guard
  WHERE singleton AND (SELECT count(*) FROM mpcrm_session_guard)=1`).Scan(&g.id, &g.oid, &g.shape)
	if errors.Is(err, pgx.ErrNoRows) {
		return g, lost("missing session guard record")
	}
	if err != nil {
		return g, sessionStoreError(err)
	}
	if r.expectedID != "" && g.id != r.expectedID {
		return g, lost("session storage identity differs from the installation")
	}
	return g, nil
}

func (r *SessionRepository) Identity(ctx context.Context) (string, error) {
	var g guardRecord
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		var err error
		g, err = r.checkData(ctx, tx, true)
		return err
	})
	return g.id, sessionStoreError(err)
}

// Compare the effective columns and constraints independently of their SQL names.
// The reference is generated from our DDL once at adoption, using this server's
// catalog representation. Periodic checks only read the stored fingerprint.
const shapeSQL = `SELECT md5(jsonb_build_array(
 c.relkind, c.relrowsecurity, c.relforcerowsecurity, c.relispartition,
 (SELECT jsonb_agg(jsonb_build_array(a.attnum,a.attname,a.atttypid,a.atttypmod,a.attcollation,
   a.attnotnull,a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum)
  FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d
    ON d.adrelid=a.attrelid AND d.adnum=a.attnum
  WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped),
 (SELECT jsonb_agg(jsonb_build_array(pg_get_constraintdef(k.oid),k.convalidated,k.condeferrable,
   k.condeferred) ORDER BY pg_get_constraintdef(k.oid))
  FROM pg_catalog.pg_constraint k WHERE k.conrelid=c.oid AND k.contype IN ('p','c','u','f','x'))
 )::text) FROM pg_catalog.pg_class c WHERE c.oid=$1`

func shapeOf(ctx context.Context, tx pgx.Tx, oid uint32) (string, error) {
	var shape string
	err := tx.QueryRow(ctx, shapeSQL, oid).Scan(&shape)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", lost("session table is missing")
	}
	return shape, err
}

// current_schema returns the literal catalog name, which may contain a comma
// or a quote. Resolve its OID by value, without parsing it as SQL identifier text.
const sessionNamespaceOID = `(SELECT oid FROM pg_catalog.pg_namespace WHERE nspname=pg_catalog.current_schema())`

func storageOID(ctx context.Context, tx pgx.Tx) (uint32, error) {
	var oid uint32
	err := tx.QueryRow(ctx, `SELECT c.oid FROM pg_catalog.pg_class c WHERE c.oid=to_regclass('mpcrm_web_sessions')
  AND c.relnamespace=`+sessionNamespaceOID+` AND c.relkind='r' AND c.relpersistence='p'`).Scan(&oid)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, lost("original session table is missing")
	}
	return oid, err
}

// SHARE protects the singleton against concurrent edits. ACCESS SHARE on session
// rows prevents relation replacement without serializing normal authentication.
func (r *SessionRepository) checkData(ctx context.Context, tx pgx.Tx, full bool) (guardRecord, error) {
	var g guardRecord
	if _, err := tx.Exec(ctx, `LOCK TABLE mpcrm_session_guard IN SHARE MODE; LOCK TABLE mpcrm_web_sessions IN ACCESS SHARE MODE`); err != nil {
		return g, sessionStoreError(err)
	}
	g, err := r.readGuard(ctx, tx)
	if err != nil {
		return g, err
	}
	oid, err := storageOID(ctx, tx)
	if err != nil {
		return g, err
	}
	if oid != g.oid {
		return g, lost("session table was replaced")
	}
	if full {
		shape, err := shapeOf(ctx, tx, oid)
		if err != nil {
			return g, err
		}
		if shape != g.shape {
			return g, lost("session table schema changed")
		}
	}
	return g, nil
}

func (r *SessionRepository) Prepare(ctx context.Context, allowCreate bool) error {
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('mpcrm_web_sessions.schema', 0))"); err != nil {
			return err
		}
		var guard, records bool
		if err := tx.QueryRow(ctx, `SELECT to_regclass('mpcrm_session_guard') IS NOT NULL,
   to_regclass('mpcrm_web_sessions') IS NOT NULL`).Scan(&guard, &records); err != nil {
			return err
		}
		if !guard {
			if r.expectedID != "" {
				return lost("pinned session guard is missing")
			}
			if !records {
				if !allowCreate {
					return lost("session table is missing; explicit initialization required")
				}
				// Missing both markers cannot establish a first install in an already populated schema.
				var populated bool
				if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_class WHERE relnamespace=`+sessionNamespaceOID+` AND relkind IN ('r','p','v','m','f'))`).Scan(&populated); err != nil {
					return err
				}
				if populated {
					return lost("session storage absent in a populated schema")
				}
				if _, err := tx.Exec(ctx, "CREATE TABLE mpcrm_web_sessions "+sessionTableColumns); err != nil {
					return err
				}
			}
			if _, err := tx.Exec(ctx, "LOCK TABLE mpcrm_web_sessions IN SHARE MODE"); err != nil {
				return err
			}
			oid, err := storageOID(ctx, tx)
			if err != nil {
				return err
			}
			actual, err := shapeOf(ctx, tx, oid)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, "CREATE TEMP TABLE mpcrm_expected_session_shape "+sessionTableColumns+" ON COMMIT DROP"); err != nil {
				return err
			}
			var reference uint32
			if err := tx.QueryRow(ctx, "SELECT 'pg_temp.mpcrm_expected_session_shape'::regclass::oid").Scan(&reference); err != nil {
				return err
			}
			expected, err := shapeOf(ctx, tx, reference)
			if err != nil {
				return err
			}
			if actual != expected {
				return lost("existing session table does not match the supported schema")
			}
			if _, err := tx.Exec(ctx, createGuard); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, "INSERT INTO mpcrm_session_guard (singleton,table_oid,shape) VALUES (true,$1,$2)", oid, actual); err != nil {
				return err
			}
		}
		g, err := r.checkData(ctx, tx, true)
		if err != nil {
			return err
		}
		return checkHooks(ctx, tx, g.oid, true)
	})
	return sessionStoreError(err)
}

func (r *SessionRepository) Check(ctx context.Context) error  { return r.check(ctx, false) }
func (r *SessionRepository) Repair(ctx context.Context) error { return r.check(ctx, true) }

func (r *SessionRepository) check(ctx context.Context, repair bool) error {
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if repair {
			if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('mpcrm_web_sessions.schema', 0))"); err != nil {
				return err
			}
		}
		g, err := r.checkData(ctx, tx, true)
		if err != nil {
			return err
		}
		return checkHooks(ctx, tx, g.oid, repair)
	})
	return sessionStoreError(err)
}

func (r *SessionRepository) write(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	var tag pgconn.CommandTag
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if _, err := r.checkData(ctx, tx, false); err != nil {
			return err
		}
		var err error
		tag, err = tx.Exec(ctx, sql, args...)
		return err
	})
	return tag, sessionStoreError(err)
}

func (r *SessionRepository) RevokeAll(ctx context.Context) error {
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if _, err := r.checkData(ctx, tx, true); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "UPDATE mpcrm_web_sessions SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL")
		return err
	})
	return sessionStoreError(err)
}
