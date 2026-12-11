package postgres

import (
	"context"
	"github.com/jackc/pgx/v5"
)

// A trigger never includes the row or credential in a notification. In the
// event of an invalid digest, request a full cache invalidation instead.
const notificationBody = `
BEGIN
 IF TG_OP = 'TRUNCATE' THEN
  PERFORM pg_notify('mpcrm_session_changes', '*');
 ELSE
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.digest IS DISTINCT FROM NEW.digest) THEN
   PERFORM pg_notify('mpcrm_session_changes', CASE WHEN OLD.digest ~ '^[0-9a-f]{64}$' THEN OLD.digest ELSE '*' END);
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
   PERFORM pg_notify('mpcrm_session_changes', CASE WHEN NEW.digest ~ '^[0-9a-f]{64}$' THEN NEW.digest ELSE '*' END);
  END IF;
 END IF;
 RETURN NULL;
END;
`
const functionOK = `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
 JOIN pg_catalog.pg_language l ON l.oid=p.prolang WHERE p.pronamespace=current_schema()::regnamespace
 AND p.proname='mpcrm_notify_session_change' AND p.pronargs=0 AND p.prorettype='trigger'::regtype
 AND l.lanname='plpgsql' AND p.prokind='f' AND NOT p.prosecdef AND p.provolatile='v'
 AND p.proconfig=ARRAY['search_path=pg_catalog'] AND p.prosrc=$1)`
const triggerOK = `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
 JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid WHERE t.tgrelid=$1 AND t.tgname=$2
 AND t.tgtype=$3 AND t.tgenabled='A' AND t.tgqual IS NULL AND t.tgnargs=0 AND t.tgattr=''::int2vector
 AND NOT t.tgisinternal AND p.pronamespace=current_schema()::regnamespace
 AND p.proname='mpcrm_notify_session_change' AND p.pronargs=0)`

// Return false only for missing/broken auxiliary objects. No row or guard
// data is modified by repair. Names and definitions are constants owned here.
func checkHooks(ctx context.Context, tx pgx.Tx, oid uint32, repair bool) error {
	var ok bool
	if err := tx.QueryRow(ctx, functionOK, notificationBody).Scan(&ok); err != nil {
		return err
	}
	if !ok {
		if !repair {
			return auxiliary("session notification function is missing or changed")
		}
		if _, err := tx.Exec(ctx, `CREATE OR REPLACE FUNCTION mpcrm_notify_session_change() RETURNS trigger
   LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $$`+notificationBody+"$$"); err != nil {
			return err
		}
	}
	for _, t := range []struct {
		name, events, scope string
		flags               int16
	}{
		{"mpcrm_session_rows", "INSERT OR UPDATE OR DELETE", "ROW", 29},
		{"mpcrm_session_truncate", "TRUNCATE", "STATEMENT", 32},
	} {
		if err := tx.QueryRow(ctx, triggerOK, oid, t.name, t.flags).Scan(&ok); err != nil {
			return err
		}
		if ok {
			continue
		}
		if !repair {
			return auxiliary("session notification trigger is missing or changed")
		}
		// Dropping only our named trigger on the previously validated data table
		// also repairs disabled triggers or a callback attached to the wrong event.
		if _, err := tx.Exec(ctx, "DROP TRIGGER IF EXISTS "+t.name+" ON mpcrm_web_sessions; CREATE TRIGGER "+t.name+
			" AFTER "+t.events+" ON mpcrm_web_sessions FOR EACH "+t.scope+" EXECUTE FUNCTION mpcrm_notify_session_change(); "+
			"ALTER TABLE mpcrm_web_sessions ENABLE ALWAYS TRIGGER "+t.name); err != nil {
			return err
		}
	}
	for _, idx := range []struct{ name, col, predicate, where string }{
		{"mpcrm_web_sessions_by_subject", "subject_id", "", ""},
		{"mpcrm_web_sessions_by_expiry", "expires_at", "(revoked_at IS NULL)", " WHERE revoked_at IS NULL"},
	} {
		var exists, owned bool
		err := tx.QueryRow(ctx, `SELECT true, coalesce(i.indrelid=$1 AND NOT i.indisprimary
     AND NOT EXISTS(SELECT FROM pg_catalog.pg_constraint k WHERE k.conindid=c.oid),false),
   coalesce(i.indrelid=$1 AND i.indisvalid AND i.indisready AND NOT i.indisunique AND i.indnatts=1
     AND am.amname='btree' AND pg_get_indexdef(c.oid,1,true)=$3 AND coalesce(pg_get_expr(i.indpred,i.indrelid),'')=$4,false)
   FROM pg_catalog.pg_class c LEFT JOIN pg_catalog.pg_index i ON i.indexrelid=c.oid
   LEFT JOIN pg_catalog.pg_am am ON am.oid=c.relam
   WHERE c.relnamespace=current_schema()::regnamespace AND c.relname=$2`, oid, idx.name, idx.col, idx.predicate).Scan(&exists, &owned, &ok)
		if err == pgx.ErrNoRows {
			exists, ok = false, false
		} else if err != nil {
			return err
		}
		if ok {
			continue
		}
		if !repair || (exists && !owned) {
			return auxiliary("session index is missing, changed or belongs to another relation")
		}
		if exists {
			if _, err := tx.Exec(ctx, "DROP INDEX "+idx.name); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, "CREATE INDEX "+idx.name+" ON mpcrm_web_sessions ("+idx.col+")"+idx.where); err != nil {
			return err
		}
	}
	return nil
}
