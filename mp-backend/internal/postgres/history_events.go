package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

const recordChanges = recordNamespace + ".record_changes"

var _ records.HistoryRepository = (*RecordRepository)(nil)

// The journal survives catalog edits. A missing table on an existing
// installation must not silently restart change cursors at one.
func reconcileHistory(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='record_history_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		if _, err := tx.Exec(ctx, `CREATE TABLE `+recordChanges+` (
 event_id bigint GENERATED ALWAYS AS IDENTITY (MAXVALUE 9007199254740991 CACHE 1) PRIMARY KEY,
 object_key text NOT NULL, record_id uuid NOT NULL,
 version bigint NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
 action text NOT NULL CHECK(action IN ('create','update','delete','restore','purge')),
 actor_id uuid NOT NULL, changed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 values_before jsonb NOT NULL, values_after jsonb NOT NULL);
 CREATE INDEX ON `+recordChanges+` (record_id,event_id);
 CREATE INDEX ON `+recordChanges+` (object_key,event_id);
 CREATE INDEX ON `+recordChanges+` (record_id,event_id) WHERE action='purge';
 ALTER TABLE `+accountRegistration+` ADD COLUMN record_history_store oid;
 UPDATE `+accountRegistration+` SET record_history_store='`+recordChanges+`'::regclass::oid WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN record_history_store SET NOT NULL`); err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(record_history_store=pg_catalog.to_regclass($1)::oid,false)
 FROM `+accountRegistration+` WHERE singleton`, recordChanges).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("record history was lost or replaced")
	}
	return nil
}

// LISTEN must not consume a slot in the ordinary query pool. Wake after
// LISTEN commits to cover changes which raced startup or reconnection.
func (r *RecordRepository) WatchChanges(ctx context.Context, wake func(string)) error {
	connect, cancel := context.WithTimeout(ctx, probeTimeout)
	conn, err := pgx.ConnectConfig(connect, r.pool.Config().ConnConfig.Copy())
	cancel()
	if err != nil {
		return err
	}
	defer func() {
		end, cancel := context.WithTimeout(context.Background(), probeTimeout)
		defer cancel()
		_ = conn.Close(end)
	}()
	setup, cancel := context.WithTimeout(ctx, probeTimeout)
	_, err = conn.Exec(setup, "LISTEN mpcrm_record_changes; LISTEN mpcrm_collaboration_changes")
	cancel()
	if err != nil {
		return err
	}
	const revisions = `(SELECT acl_revision FROM ` + accountRegistration + ` WHERE singleton),
 (SELECT digest FROM mpcrm_data.publication_state WHERE singleton)`
	var head, acl int64
	var revision string
	initial, finish := context.WithTimeout(ctx, probeTimeout)
	err = conn.QueryRow(initial, "SELECT ("+changeHeadSQL+"),"+revisions).Scan(&head, &acl, &revision)
	finish()
	if err != nil {
		return err
	}
	wake("")
	for {
		// Probe just the shared listener after silence. An undetected
		// broken connection would otherwise never trigger catch-up.
		wait, end := context.WithTimeout(ctx, 15*time.Second)
		n, err := conn.WaitForNotification(wait)
		end()
		if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil && !conn.IsClosed() {
			probe, cancel := context.WithTimeout(ctx, probeTimeout)
			err = conn.Ping(probe)
			cancel()
			if err == nil {
				continue
			}
		}
		if err != nil {
			return err
		}
		if n.Channel == "mpcrm_collaboration_changes" && n.Payload == "settings" {
			wake(records.SettingsSource)
			continue
		}
		if n.Channel != "mpcrm_record_changes" {
			wake("")
			continue
		}
		// Keep NOTIFY free of object names. A bounded journal lookup on
		// this listener replaces a separate check on every unrelated socket.
		// Mixed batches, membership changes and missing hints stay global.
		previousACL, previousRevision := acl, revision
		var source string
		read, finish := context.WithTimeout(ctx, probeTimeout)
		err = conn.QueryRow(read, `SELECT `+revisions+`,coalesce(max(event_id),$1),
 CASE WHEN count(*) BETWEEN 1 AND 256 AND min(object_key)=max(object_key)
  THEN min(object_key) ELSE '' END
 FROM (SELECT event_id,object_key FROM `+recordChanges+`
 WHERE event_id>$1 ORDER BY event_id DESC LIMIT 257) recent`, head).Scan(&acl, &revision, &head, &source)
		finish()
		if err != nil {
			return err
		}
		if acl != previousACL || revision != previousRevision || source == "User" || source == "Group" || source == "Role" {
			source = ""
		}
		wake(source)
	}
}

const changeHeadSQL = "SELECT coalesce(max(event_id),0) FROM " + recordChanges

func (r *RecordRepository) ChangeHead(ctx context.Context) (int64, error) {
	var head int64
	err := r.pool.QueryRow(ctx, changeHeadSQL).Scan(&head)
	return head, err
}

// Active and trashed rows share read scopes. A removed row no longer has a
// grant and its identifier must never be broadcast to object subscribers.
func (t *recordTx) changeSelection(ref records.Ref) (selection, error) {
	if err := t.allow(ref.Object, "read"); err != nil {
		return selection{}, err
	}
	condition := "l.id IS NOT NULL"
	if ref.Object == "User" {
		condition = activeClause(ref.Object)
	}
	plan := t.lifecycleSelection(ref.Object, condition)
	if ref.ID != "" {
		plan.from += " AND o.id=" + addArg(&plan.args, ref.ID)
	}
	return plan, nil
}

func (r *RecordRepository) Changes(ctx context.Context, actor access.Principal, ref records.Ref, after int64, limit int) (records.ChangePage, error) {
	if !metadata.ValidObjectKey(ref.Object) || ref.ID != "" && !records.ValidID(ref.ID) || after < 0 || after > records.MaxSafeInteger || limit < 1 || limit > 1000 {
		return records.ChangePage{}, records.ErrInvalid
	}
	var page records.ChangePage
	err := r.run(ctx, actor, func(t *recordTx) error {
		plan, err := t.changeSelection(ref)
		if err != nil {
			return err
		}
		if ref.ID != "" {
			// A subscription must notice revoked access even without new events.
			if err := t.QueryRow(ctx, "SELECT 1"+plan.tables+plan.from, plan.args...).Scan(new(int)); err != nil {
				return err
			}
		}
		if err := t.QueryRow(ctx, changeHeadSQL).Scan(&page.Cursor); err != nil {
			return err
		}
		if after > page.Cursor {
			return records.ErrConflict
		}
		if after == page.Cursor {
			return nil
		}
		stmt := "SELECT h.event_id,h.record_id::text,h.version,h.action" + plan.tables +
			" JOIN " + recordChanges + " h ON h.record_id=o.id AND h.object_key=$1" + plan.from +
			" AND h.action<>'purge' AND h.event_id>" + addArg(&plan.args, after) + " ORDER BY h.event_id LIMIT " + addArg(&plan.args, limit+1)
		rows, err := t.Query(ctx, stmt, plan.args...)
		if err != nil {
			return err
		}
		change := records.RecordChange{Object: ref.Object}
		_, err = pgx.ForEachRow(rows, []any{&change.EventID, &change.ID, &change.Version, &change.Action}, func() error {
			if len(page.Items) == limit {
				page.More = true
				page.Cursor = page.Items[limit-1].EventID
			} else {
				page.Items = append(page.Items, change)
			}
			return nil
		})
		return err
	})
	if err != nil {
		return records.ChangePage{}, err
	}
	return page, nil
}
