package postgres

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

// Discover interested definitions as part of the journal append. A write
// without a matching trigger has no extra round trip and needs no running worker.
const workflowInterests = `ARRAY(SELECT h.event_id FROM inserted h WHERE EXISTS (
  SELECT FROM ` + workflowDrafts + ` d JOIN ` + workflowVersions + ` v ON v.key=d.key AND v.version=d.active
  WHERE v.definition->>'object'=h.object_key AND
   ((v.definition->'trigger'->'events') ? h.action OR (v.definition->'trigger') ? 'dateField' OR (h.object_key='Task' AND (v.definition->'trigger') ? 'events'))
 ))`

func (t *recordTx) triggerWorkflows(ids []int64) error {
	if len(ids) == 0 || t.suppressWorkflows || t.workflowDepth >= workflows.MaxDepth || t.actor.SubjectID == "" {
		return nil
	}
	rows, err := t.Query(t.ctx, `SELECT event_id,record_id::text,object_key,action FROM `+recordChanges+` WHERE event_id=ANY($1) ORDER BY event_id`, ids)
	if err != nil {
		return err
	}
	type event struct {
		id                     int64
		record, object, action string
	}
	events, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (event, error) {
		var e event
		err := row.Scan(&e.id, &e.record, &e.object, &e.action)
		return e, err
	})
	if err != nil {
		return err
	}
	rows, err = t.Query(t.ctx, activeProcesses+" WHERE v.definition->'trigger' ?| ARRAY['events','dateField'] ORDER BY v.key")
	if err != nil {
		return err
	}
	defs, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (process, error) { var d process; err := d.scan(row); return d, err })
	if err != nil {
		return err
	}
	for _, e := range events {
		for _, d := range defs {
			if d.Object != e.object {
				continue
			}
			f := d.InitialFrame()
			f.Put("context.id", "uuid", e.record)
			if err := d.Parameters.Bind(f, "input", nil); err != nil {
				return err
			}
			cause := fmt.Sprintf("%d:%s", e.id, t.workflowCause)
			if slices.Contains(d.Trigger.Events, e.action) || matchesTaskEvent(t.history[e.record], d.Trigger.Events) {
				if _, err := t.beginProcess(d, f, launch{Cause: "event:" + cause, Depth: t.workflowDepth}); err != nil {
					return err
				}
			}
			field := d.Trigger.DateField
			if field == "" {
				continue
			}
			if _, changed := t.history[e.record].After.Columns[field]; !changed && e.action == "update" {
				continue
			}
			// Changing or clearing an appointment retires the old occurrence.
			// Its queued ticket becomes a harmless no-op, even after a restart.
			if _, err := t.Exec(t.ctx, `UPDATE `+workflowRuns+` SET status='cancelled',wake_at=NULL
      WHERE key=$1 AND status='pending' AND cause LIKE 'date:%'
       AND frame->'context.id'->>'Data'=$2`, d.Key, e.record); err != nil {
				return err
			}
			if e.action == "delete" || e.action == "purge" {
				continue
			}
			row, err := t.read(records.Ref{Object: e.object, ID: e.record})
			if errors.Is(err, records.ErrNotFound) || errors.Is(err, records.ErrForbidden) {
				continue
			}
			if err != nil {
				return err
			}
			when, _ := row.Values[field].(string)
			if when == "" {
				continue
			}
			layout := time.DateOnly
			if strings.Contains(when, "T") {
				layout = time.RFC3339Nano
			}
			due, err := time.Parse(layout, when)
			if err != nil {
				return records.ErrInvalid
			}
			if _, err = t.beginProcess(d, f, launch{Cause: "date:" + cause, Depth: t.workflowDepth, Due: due}); err != nil {
				return err
			}
		}
	}
	return nil
}
