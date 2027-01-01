package postgres

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
)

var _ planning.Repository = (*RecordRepository)(nil)

// Operations which require all selected records cannot use a partial,
// ACL-filtered page. Check both row scopes and the precise scalar/ID grants.
func (t *recordTx) planningRead(object string, ids []string, attrs ...string) error {
	if err := t.allow(object, "read"); err != nil {
		return err
	}
	d := t.decisions[object]
	plan := t.baseSelection(object)
	plan.from += " AND o.id=ANY(" + addArg(&plan.args, ids) + "::text[]::uuid[])"
	rows, err := t.Query(t.ctx, "SELECT "+plan.mask+plan.tables+plan.from, plan.args...)
	if err != nil {
		return err
	}
	var mask metadata.RowScopes
	tag, err := pgx.ForEachRow(rows, []any{&mask}, func() error {
		for _, a := range attrs {
			field := strings.TrimSuffix(strings.TrimSuffix(a, "Ids"), "Id")
			if !records.ReadableField(t.cat, t.actor, object, field) || !t.cat.AttributeUse(object, a).Visible || !d.PermitsValue("read", mask, field, a) {
				return records.ErrForbidden
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if int(tag.RowsAffected()) != len(ids) {
		return records.ErrNotFound
	}
	return nil
}

func (r *RecordRepository) Availability(ctx context.Context, p access.Principal, q planning.Availability) ([]planning.Interval, error) {
	if !q.Valid() {
		return nil, records.ErrInvalid
	}
	ids := make([]string, 0, len(q.Requirements))
	for _, v := range q.Requirements {
		ids = append(ids, v.ResourceID)
	}
	result := []planning.Interval{}
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.allowBooking(); err != nil {
			return err
		}
		if q.BookingID != "" {
			if err := t.planningRead("Booking", []string{q.BookingID}, "start", "end"); err != nil {
				return err
			}
			actions, err := t.bookingActions(q.BookingID)
			if err != nil {
				return err
			}
			if !slices.Contains(actions, "update") {
				return records.ErrForbidden
			}
			got, err := t.recordVersion(records.Ref{Object: "Booking", ID: q.BookingID}, false)
			if err != nil {
				return err
			}
			if got != q.BookingVersion {
				return records.ErrVersionConflict
			}
		}
		if err := t.planningRead("PlanningResource", ids, "timeZone", "capacity", "wipLimit"); err != nil {
			return err
		}
		if err := t.requireBookable(ids, "read"); err != nil {
			return err
		}
		states, err := t.resourceStates(ids, false)
		if err != nil {
			return err
		}
		if len(states) != len(ids) {
			return records.ErrNotFound
		}
		if err = t.loadCalendars(states, ids, &q.Interval, q.BookingID); err != nil {
			return err
		}
		shared := []planning.Interval{{Start: q.Start.UTC(), End: q.End.UTC()}}
		for _, v := range q.Requirements {
			s := states[v.ResourceID]
			if s.durationOnly {
				return nil
			}
			free, err := s.Available(q.Interval, s.loads, v.Quantity)
			if err != nil {
				return err
			}
			shared = planning.Intersect(shared, free)
			if len(shared) == 0 {
				return nil
			}
		}
		presence, err := t.presenceLoads(states, &q.Interval, false, q.BookingID)
		if err != nil {
			return err
		}
		for _, loads := range presence {
			free, err := personCalendar().Available(q.Interval, loads, 1)
			if err != nil {
				return err
			}
			shared = planning.Intersect(shared, free)
			if len(shared) == 0 {
				return nil
			}
		}
		for _, span := range shared {
			if span.End.Sub(span.Start) >= time.Duration(q.DurationSeconds)*time.Second {
				result = append(result, span)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// These projections share the standard filter compiler, attribute masks,
// relation permissions and cursor format with the record query endpoints.
func (r *RecordRepository) ResourceCalendar(ctx context.Context, p access.Principal, q planning.Calendar) (records.QueryPage, error) {
	if !q.Interval.Valid() || len(q.ResourceIDs) == 0 || len(q.ResourceIDs) > planning.MaxAllocations {
		return records.QueryPage{}, records.ErrInvalid
	}
	seen := map[string]bool{}
	for _, id := range q.ResourceIDs {
		if !records.ValidID(id) || seen[id] {
			return records.QueryPage{}, records.ErrInvalid
		}
		seen[id] = true
	}
	filter, err := json.Marshal(map[string]any{"op": "and", "args": []map[string]any{
		{"field": "start", "op": "lt", "value": q.End.UTC()},
		{"field": "end", "op": "gt", "value": q.Start.UTC()},
	}})
	if err != nil {
		return records.QueryPage{}, err
	}
	return r.planningTargets(ctx, p, "Occupancy", "resource", q.ResourceIDs, records.Query{Filter: filter, Limit: q.Limit, Cursor: q.Cursor, Sort: []records.QuerySort{{Field: "start"}}})
}

func (r *RecordRepository) ResourceBacklog(ctx context.Context, p access.Principal, source planning.Backlog) (records.QueryPage, error) {
	q := records.Query{Limit: source.Limit, Cursor: source.Cursor, Filter: json.RawMessage(`{"field":"status","op":"oneOf","value":["open","in_progress"]}`)}
	if q.Limit == 0 {
		q.Limit = records.DefaultPageSize
	}
	if !validQuery(q) || source.ListID != "" && (source.SourceObject != "" || !records.ValidID(source.ListID)) {
		return records.QueryPage{}, records.ErrInvalid
	}
	var page records.QueryPage
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.allowBooking(); err != nil {
			return err
		}
		if err := t.allow("Task", "read"); err != nil {
			return err
		}
		plan, err := t.querySelection("Task", &q)
		if err != nil {
			return err
		}
		if err := t.scopeBookingBoards(&plan); err != nil {
			return err
		}
		if source.SourceObject != "" {
			if !t.cat.BookingEnabled(source.SourceObject) {
				return records.ErrInvalid
			}
			if err := t.scopeCRMTasks(&plan, source.SourceObject); err != nil {
				return err
			}
		} else if source.ListID != "" {
			if err := t.planningRead("TaskList", []string{source.ListID}, "bookingEnabled"); err != nil {
				return err
			}
			var enabled bool
			if err := t.QueryRow(ctx, "SELECT "+attr("bookingEnabled")+" IS TRUE FROM "+objectTable("TaskList")+" WHERE id=$1", source.ListID).Scan(&enabled); err != nil {
				return err
			}
			if !enabled {
				return records.ErrInvalid
			}
			link, err := t.cat.QueryLink("Task", "list")
			if err != nil || link.Key != "listId" {
				return records.ErrInvalid
			}
			guard, err := t.visibleAt("Task", link, plan.mask, &plan.args)
			if err != nil {
				return err
			}
			plan.from += " AND " + guard + " AND o." + attr(link.Key) + "=" + addArg(&plan.args, source.ListID)
		}
		plan.cursorScope, _ = json.Marshal([]string{"backlog", source.SourceObject, source.ListID})
		page, err = t.pageFromSelection("Task", q, plan)
		return err
	})
	return page, err
}

// A backlog confirmation must leave the task in the same queue the actor
// can read. Recheck access and any active booking even when the board has
// switched between manual and automatic since the availability check.
func (t *recordTx) validateBookingBacklog(ids []string) error {
	if err := t.allowBooking(); err != nil {
		return err
	}
	if err := t.planningRead("Task", ids, "boardId", "start", "end", "status"); err != nil {
		return err
	}
	plan := t.baseSelection("Task")
	if err := t.scopeBookingBoards(&plan); err != nil {
		return err
	}
	plan.from += " AND o.id=ANY(" + addArg(&plan.args, ids) + "::text[]::uuid[]) AND o." + attr("status") +
		" IN ('open','in_progress') AND o." + attr("start") + "<o." + attr("end")
	var count int
	if err := t.QueryRow(t.ctx, "SELECT count(*)"+plan.tables+plan.from, plan.args...).Scan(&count); err != nil {
		return err
	}
	if count != len(ids) {
		return records.ErrForbidden
	}
	return nil
}

// The source controls which workspace the picker searches. Only a readable
// board with a nonempty resource selection can contribute tasks to a page.
func (t *recordTx) scopeBookingBoards(plan *selection) error {
	if err := t.allow("TaskBoard", "read"); err != nil {
		return err
	}
	visible := func(object, field string) (string, error) {
		link, err := t.cat.QueryLink(object, field)
		if err != nil {
			return "", records.ErrInvalid
		}
		return t.queryVisibility(object, link, &plan.args)
	}
	board, err := visible("Task", "board")
	if err != nil {
		return err
	}
	resources, err := visible("TaskBoard", "resources")
	if err != nil {
		return err
	}
	read := t.scopeFilter("TaskBoard", t.decisions["TaskBoard"], "read", &plan.args)
	// A manual booking can use a subset. An automatic board requires
	// every resource, even those which cannot appear in the picker.
	allowed := t.bookableResources(&plan.args, "create")
	if category, durationOnly := t.resourceSectionMode(); category != "" {
		allowed += " EXCEPT SELECT r.id FROM " + objectTable("PlanningResource") + " r" + category + " WHERE " + durationOnly
	}
	required := edgeTable("TaskBoard", "resources")
	eligible := "req.target_id IN (" + allowed + ")"
	complete := "NOT EXISTS(SELECT FROM " + required + " rest WHERE rest.source_id=o.id AND rest.target_id NOT IN (" + allowed + "))"
	if _, configured := t.defs.Objects["TaskBoard"].Fields["autoBooking"]; configured {
		complete = "(o." + attr("autoBooking") + " IS NOT TRUE OR " + complete + ")"
	}
	plan.from += " AND (" + board + ") AND o." + attr("boardId") + " IN (SELECT o.id FROM " + objectTable("TaskBoard") + " o JOIN " +
		required + " req ON req.source_id=o.id WHERE " + activeKeyPredicate("TaskBoard", "o") +
		"(" + read + ") AND (" + resources + ") AND " + eligible + " AND " + complete + ")"
	// Desired dates reserve no capacity. Even a private booking takes
	// the task out of the queue, without exposing the reservation.
	plan.from += " AND NOT EXISTS(SELECT FROM " + objectTable("Booking") + " b WHERE " +
		activeKeyPredicate("Booking", "b") + "b." + attr("taskId") + "=o.id)"
	return nil
}

func (r *RecordRepository) TaskAssignments(ctx context.Context, p access.Principal, id string) (records.QueryPage, error) {
	if !records.ValidID(id) {
		return records.QueryPage{}, records.ErrInvalid
	}
	return r.planningTargets(ctx, p, "Booking", "task", []string{id}, records.Query{})
}

// UUIDs are references, not scalar expression fields. Verify every target
// once, then apply one array predicate with the row-specific link guard.
func (r *RecordRepository) planningTargets(ctx context.Context, p access.Principal, object, field string, ids []string, q records.Query) (records.QueryPage, error) {
	if q.Limit == 0 {
		q.Limit = records.DefaultPageSize
	}
	if !validQuery(q) {
		return records.QueryPage{}, records.ErrInvalid
	}
	var page records.QueryPage
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.allowBooking(); err != nil {
			return err
		}
		link, err := t.cat.QueryLink(object, field)
		binding, ok := t.cat.RelationBinding(object, field)
		if err != nil || !ok || binding.Reversed || binding.OwnerCardinality != "one" {
			return records.ErrInvalid
		}
		if err = t.planningRead(binding.TargetObject, ids); err != nil {
			return err
		}
		if binding.TargetObject == "PlanningResource" {
			if err := t.requireBookable(ids, "read"); err != nil {
				return err
			}
		}
		plan, err := t.querySelection(object, &q)
		if err != nil {
			return err
		}
		guard, err := t.visibleAt(object, link, plan.mask, &plan.args)
		if err != nil {
			return err
		}
		plan.from += " AND (" + guard + ") AND o." + attr(link.Key) + "=ANY(" + addArg(&plan.args, ids) + "::text[]::uuid[])"
		page, err = t.pageFromSelection(object, q, plan)
		return err
	})
	return page, err
}
