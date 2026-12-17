package postgres

import (
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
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

// Bind event filters to the ordinary query policy at publication. The actual
// event is rechecked as its writer against the final transactional snapshot.
func (t *recordTx) checkEventTrigger(d workflows.Definition) error {
	tr := d.Trigger
	if !tr.HasEventCriteria() && !slices.Contains(tr.Events, "purge") {
		return nil
	}
	if err := t.allow(d.Object, "read"); err != nil {
		return err
	}
	access := t.decisions[d.Object]
	if slices.Contains(tr.Events, "purge") && !access.Admin {
		return records.ErrForbidden
	}
	for _, field := range append(slices.Clone(tr.Fields), tr.RelationKey) {
		if field != "" && (!records.ReadableField(t.cat, t.actor, d.Object, field) || !access.Permits("read", metadata.AnyScope, field)) {
			return records.ErrForbidden
		}
	}
	if len(tr.Filter) > 0 {
		plan := t.baseSelection(d.Object)
		if _, err := t.queryFilter(d.Object, tr.Filter, "", &plan); err != nil {
			if errors.Is(err, records.ErrInvalid) {
				return &workflows.Issue{Input: "trigger.filter"}
			}
			return err
		}
	}
	return nil
}

func (e *pendingChange) changedField(c *metadata.Catalog, field string) bool {
	if _, changed := e.After.Links[field]; changed {
		return true
	}
	_, typ, ok := c.RecordField(e.Object, field)
	if !ok {
		return false
	}
	for _, a := range typ.Attributes {
		if _, changed := e.After.Columns[field+a.Suffix]; changed {
			return true
		}
	}
	return false
}

func changedLink(before, after []records.Ref, target string) bool {
	known := make(map[records.Ref]bool, len(before))
	for _, ref := range before {
		known[ref] = true
	}
	for _, ref := range after {
		if !known[ref] && (target == "" || target == ref.Object) {
			return true
		}
	}
	return false
}

func (t *recordTx) matchesWorkflowEvent(e *pendingChange, tr workflows.Trigger) (bool, error) {
	ordinary := slices.Contains(tr.Events, e.Action) || matchesTaskEvent(e, tr.Events)
	add, remove := slices.Contains(tr.Events, "relate"), slices.Contains(tr.Events, "unrelate")
	if !ordinary && (!add && !remove || len(e.After.Links) == 0) {
		return false, nil
	}
	if ordinary && !tr.HasEventCriteria() && e.Action != "purge" {
		return true, nil
	}
	ref := records.Ref{Object: e.Object, ID: e.ID}
	if err := t.checkAccess(ref, "read", tr.Fields); err != nil {
		return false, err
	}
	if e.Action == "purge" {
		return t.decisions[e.Object].Admin, nil
	}
	if !ordinary {
		matched := false
		for field, after := range e.After.Links {
			if tr.RelationKey != "" && tr.RelationKey != field || !records.ReadableField(t.cat, t.actor, e.Object, field) {
				continue
			}
			before := e.Before.Links[field]
			if add && changedLink(before, after, tr.TargetKey) || remove && changedLink(after, before, tr.TargetKey) {
				if err := t.checkAccess(ref, "read", []string{field}); err != nil {
					if errors.Is(err, records.ErrForbidden) {
						continue
					}
					return false, err
				}
				matched = true
				break
			}
		}
		if !matched {
			return false, nil
		}
	}
	matches := 0
	for _, field := range tr.Fields {
		if !records.ReadableField(t.cat, t.actor, e.Object, field) {
			return false, nil
		}
		if e.changedField(t.cat, field) {
			matches++
		}
	}
	if len(tr.Fields) > 0 && (matches == 0 || tr.FieldMode == "all" && matches != len(tr.Fields)) {
		return false, nil
	}
	return t.matchesEventFilter(ref, tr, e.Action == "delete")
}

func (t *recordTx) matchesEventFilter(ref records.Ref, tr workflows.Trigger, trash bool) (bool, error) {
	if len(tr.Filter) == 0 {
		return true, nil
	}
	plan := t.baseSelection(ref.Object)
	if trash {
		plan = t.trashSelection(ref.Object)
	}
	predicate, err := t.queryFilter(ref.Object, tr.Filter, "", &plan)
	if err != nil {
		return false, err
	}
	var selected bool
	stmt := "SELECT EXISTS(SELECT 1" + plan.tables + plan.from + " AND o.id=" + addArg(&plan.args, ref.ID) + " AND (" + predicate + "))"
	err = t.QueryRow(t.ctx, stmt, plan.args...).Scan(&selected)
	return selected, err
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
			event, err := t.matchesWorkflowEvent(e, d.Trigger)
			// A writer who cannot inspect a field used by a trigger must
			// neither infer its value nor lose their authorized mutation.
			if err != nil && !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) && !errors.Is(err, records.ErrInvalid) {
				return nil, err
			}
			field := d.Trigger.DateField
			_, changed := e.After.Columns[field]
			reschedule := field != "" && (changed || e.Action != "update")
			if !event && !reschedule {
				continue
			}
			f := d.InitialFrame()
			f.Put("context.id", "uuid", e.ID)
			if e.Action == "purge" {
				f.Put("context.purged", "boolean", true)
				f.Put("context.version", "integer", e.PurgeVersion)
			}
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
			due, err := d.Trigger.Due(when)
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
