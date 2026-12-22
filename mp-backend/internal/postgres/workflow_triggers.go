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
    OR (v.definition->'trigger') ? 'conditions'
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
	for _, condition := range d.Trigger.EventConditions() {
		if err := t.checkEventCondition(d.Object, condition); err != nil {
			return err
		}
	}
	return nil
}

func (t *recordTx) checkEventCondition(object string, tr workflows.EventCondition) error {
	if !tr.HasEventCriteria() && !slices.Contains(tr.Events, "purge") && !slices.Contains(tr.Events, "assigned") {
		return nil
	}
	if err := t.allow(object, "read"); err != nil {
		return err
	}
	access := t.decisions[object]
	if slices.Contains(tr.Events, "assigned") {
		field := access.AssigneeField()
		if field == "" {
			return &workflows.Issue{Input: "trigger.events"}
		}
		if !t.relationIdentityVisible(object, field, metadata.AnyScope) {
			return records.ErrForbidden
		}
	}
	if slices.Contains(tr.Events, "purge") && !access.Admin {
		return records.ErrForbidden
	}
	for _, field := range append(slices.Clone(tr.Fields), tr.RelationKey) {
		if field != "" && (!records.ReadableField(t.cat, t.actor, object, field) || !access.Permits("read", metadata.AnyScope, field)) {
			return records.ErrForbidden
		}
	}
	if len(tr.BeforeFilter) != 0 {
		if _, err := t.workflowBeforePredicate(object, tr.BeforeFilter); err != nil {
			if errors.Is(err, records.ErrInvalid) {
				return &workflows.Issue{Input: "trigger.beforeFilter"}
			}
			return err
		}
	}
	if len(tr.Filter) > 0 {
		plan := t.baseSelection(object)
		if _, err := t.queryFilter(object, tr.Filter, "", &plan); err != nil {
			if errors.Is(err, records.ErrInvalid) {
				return &workflows.Issue{Input: "trigger.filter"}
			}
			return err
		}
	}
	return nil
}

func (t *recordTx) changedWorkflowField(e *pendingChange, field string, mask metadata.RowScopes) bool {
	if _, changed := e.After.Links[field]; changed {
		return t.relationIdentityVisible(e.Object, field, mask)
	}
	_, typ, ok := t.cat.RecordField(e.Object, field)
	if !ok {
		return false
	}
	for _, a := range typ.Attributes {
		key := field + a.Suffix
		if _, changed := e.After.Columns[key]; changed && t.cat.AttributeUse(e.Object, key).Visible &&
			t.decisions[e.Object].PermitsValue("read", mask, field, key) {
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

func unavailableEventCondition(err error) bool {
	return errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) || errors.Is(err, records.ErrInvalid)
}

func (t *recordTx) matchesWorkflowEvent(e *pendingChange, tr workflows.Trigger) (bool, error) {
	for _, condition := range tr.EventConditions() {
		match, err := t.matchesEventCondition(e, condition)
		// An inaccessible alternative cannot match or veto a different
		// condition that the writer is allowed to inspect.
		if unavailableEventCondition(err) {
			continue
		}
		if err != nil || match {
			return match, err
		}
	}
	return false, nil
}

func (t *recordTx) matchesEventCondition(e *pendingChange, tr workflows.EventCondition) (bool, error) {
	ordinary := slices.Contains(tr.Events, e.Action) || matchesTaskEvent(e, tr.Events)
	add, remove := slices.Contains(tr.Events, "relate"), slices.Contains(tr.Events, "unrelate")
	assign := slices.Contains(tr.Events, "assigned") && (e.Action == "create" || e.Action == "update")
	if !ordinary && (!add && !remove && !assign || len(e.After.Links) == 0) {
		return false, nil
	}
	if ordinary && !tr.HasEventCriteria() && e.Action != "purge" {
		return true, nil
	}
	ref := records.Ref{Object: e.Object, ID: e.ID}
	if e.Action == "read" {
		return t.matchesEventFilter(ref, tr, false)
	}
	if e.Action == "purge" {
		if err := t.allow(e.Object, "read"); err != nil {
			return false, err
		}
		return t.decisions[e.Object].Admin, nil
	}
	// Both link identity and individual attributes can have narrower grants
	// than the field itself. Use the row's actual scope for these checks.
	masks, err := t.readableTrackedRows(e.Object, []string{e.ID})
	if err != nil || masks[e.ID] == 0 {
		return false, err
	}
	mask := masks[e.ID]
	if !ordinary {
		matched := false
		for field, after := range e.After.Links {
			before := e.Before.Links[field]
			assigned := assign && field == t.decisions[e.Object].AssigneeField() && len(after) > 0
			linked := (tr.RelationKey == "" || tr.RelationKey == field) &&
				(add && changedLink(before, after, tr.TargetKey) || remove && changedLink(after, before, tr.TargetKey))
			if (assigned || linked) && t.relationIdentityVisible(e.Object, field, mask) {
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
		if !records.ReadableField(t.cat, t.actor, e.Object, field) || !t.decisions[e.Object].Permits("read", mask, field) {
			return false, nil
		}
		if t.changedWorkflowField(e, field, mask) {
			matches++
		}
	}
	if len(tr.Fields) > 0 && (matches == 0 || tr.FieldMode == "all" && matches != len(tr.Fields)) {
		return false, nil
	}
	match, err := t.matchesEventFilter(ref, tr, e.Action == "delete")
	if err != nil || !match || len(tr.BeforeFilter) == 0 {
		return match, err
	}
	if e.Action != "update" {
		return false, nil
	}
	return t.matchesWorkflowBefore(ref, e.Before, tr.BeforeFilter)
}

func (t *recordTx) matchesEventFilter(ref records.Ref, tr workflows.EventCondition, trash bool) (bool, error) {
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
	// The journal appends this same sorted batch. Keep definition order
	// within each record and the event start ahead of a date occurrence.
	for _, e := range batch {
		// Only the finalized command reaches this boundary. Pipeline previews,
		// cancelled mutations and failed validation leave no job to consume.
		for _, hook := range e.columnWorkflows {
			if hook.phase == "after" {
				if _, err := t.beginProcess(hook.process, hook.frame, launch{Cause: "pipeline:" + t.workflowCause, Depth: t.workflowDepth}); err != nil {
					return nil, err
				}
			}
		}
		for _, d := range defs[e.Object] {
			var event bool
			if !slices.ContainsFunc(e.columnWorkflows, func(hook columnWorkflow) bool { return hook.process.Key == d.Key }) {
				var err error
				event, err = t.matchesWorkflowEvent(e, d.Trigger)
				if err != nil {
					return nil, err
				}
			}
			reschedule := e.dateChanged(d.Trigger.DateField)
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
			due, err := t.triggerDate(e, d.Trigger)
			if err != nil {
				return nil, err
			}
			if due.IsZero() {
				continue
			}
			if err := start("date", due); err != nil {
				return nil, err
			}
		}
	}
	return links, nil
}

func (e *pendingChange) dateChanged(field string) bool {
	_, changed := e.After.Columns[field]
	return field != "" && (changed || e.Action != "update")
}

// Reuse the final authorized projection for all date triggers of this record.
// A removed or inaccessible appointment retires its old occurrence.
func (t *recordTx) triggerDate(e *pendingChange, tr workflows.Trigger) (time.Time, error) {
	if e.Action == "delete" || e.Action == "purge" {
		return time.Time{}, nil
	}
	if e.dateRow == nil {
		row, err := t.read(records.Ref{Object: e.Object, ID: e.ID})
		if errors.Is(err, records.ErrNotFound) || errors.Is(err, records.ErrForbidden) {
			row = records.Row{}
		} else if err != nil {
			return time.Time{}, err
		}
		e.dateRow = &row
	}
	when, _ := e.dateRow.Values[tr.DateField].(string)
	if when == "" {
		return time.Time{}, nil
	}
	due, err := tr.Due(when)
	if err != nil {
		return time.Time{}, records.ErrInvalid
	}
	return due, nil
}
