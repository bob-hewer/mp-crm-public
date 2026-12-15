package postgres

import (
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

// Discover definitions alongside the other history subscribers. The batch
// sees the same transaction snapshot as the later journal append.
func (t *recordTx) workflowTriggers(reads *pgx.Batch, objects, actions []string) map[string][]process {
	if t.suppressWorkflows || t.workflowDepth >= workflows.MaxDepth || t.actor.SubjectID == "" {
		return nil
	}
	defs := map[string][]process{}
	reads.Queue(activeProcesses+`
 WHERE v.definition->>'object'=ANY($1::text[]) AND (
    (v.definition->'trigger'->'events') ?| $2::text[]
    OR (v.definition->'trigger') ? 'dateField'
    OR (v.definition->>'object'='Task' AND (v.definition->'trigger') ? 'events'))
 ORDER BY v.key`, objects, actions).Query(func(rows pgx.Rows) error {
		for rows.Next() {
			var d process
			if err := d.scan(rows); err != nil {
				return err
			}
			defs[d.Object] = append(defs[d.Object], d)
		}
		return rows.Err()
	})
	return defs
}

type workflowLink struct {
	Run    string `json:"run_id"`
	Record string `json:"record_id"`
}

// Only the final cause needs the journal sequence. The run IDs come from
// fresh automatic starts (no request key), and neither the pending row nor
// the ticket is visible before commit. The caller verifies every binding.
const linkWorkflowEvents = `, linked AS (
 UPDATE ` + workflowRuns + ` r SET cause=r.cause||':'||h.event_id::text||':'||$4::text
 FROM pg_catalog.jsonb_to_recordset($3::jsonb) AS a(run_id uuid, record_id uuid)
 JOIN inserted h ON h.record_id=a.record_id
 WHERE r.id=a.run_id AND r.cause IN ('event','date')
 RETURNING r.id
)`

func (t *recordTx) triggerWorkflows(batch []*pendingChange, defs map[string][]process) ([]workflowLink, error) {
	var links []workflowLink
	if len(defs) == 0 {
		return nil, nil
	}
	// The journal appends this same sorted batch. Keep definition order
	// within each record and the event start ahead of a date occurrence.
	for _, e := range batch {
		var current *records.Row
		for _, d := range defs[e.Object] {
			event := slices.Contains(d.Trigger.Events, e.Action) || matchesTaskEvent(e, d.Trigger.Events)
			field := d.Trigger.DateField
			_, changed := e.After.Columns[field]
			reschedule := field != "" && (changed || e.Action != "update")
			if !event && !reschedule {
				continue
			}
			f := d.InitialFrame()
			f.Put("context.id", "uuid", e.ID)
			if err := d.Parameters.Bind(f, "input", nil); err != nil {
				return nil, err
			}
			start := func(kind string, due time.Time) error {
				run, err := t.beginProcess(d, f, launch{Cause: kind, Depth: t.workflowDepth, Due: due})
				if err != nil {
					return err
				}
				links = append(links, workflowLink{Run: run.ID, Record: e.ID})
				return nil
			}
			if event {
				if err := start("event", time.Time{}); err != nil {
					return nil, err
				}
			}
			if !reschedule {
				continue
			}
			// A cleared, removed or moved appointment retires the old occurrence.
			// Its queued ticket becomes a harmless no-op, even after a restart.
			if _, err := t.Exec(t.ctx, `UPDATE `+workflowRuns+` SET status='cancelled',wake_at=NULL
      WHERE key=$1 AND status='pending' AND cause LIKE 'date:%'
       AND frame->'context.id'->>'Data'=$2`, d.Key, e.ID); err != nil {
				return nil, err
			}
			if e.Action == "delete" || e.Action == "purge" {
				continue
			}
			// Every date trigger uses the same authorized final row.
			if current == nil {
				row, err := t.read(records.Ref{Object: e.Object, ID: e.ID})
				if errors.Is(err, records.ErrNotFound) || errors.Is(err, records.ErrForbidden) {
					row = records.Row{}
				} else if err != nil {
					return nil, err
				}
				current = &row
			}
			when, _ := current.Values[field].(string)
			if when == "" {
				continue
			}
			layout := time.DateOnly
			if strings.Contains(when, "T") {
				layout = time.RFC3339Nano
			}
			due, err := time.Parse(layout, when)
			if err != nil {
				return nil, records.ErrInvalid
			}
			if err := start("date", due); err != nil {
				return nil, err
			}
		}
	}
	return links, nil
}
