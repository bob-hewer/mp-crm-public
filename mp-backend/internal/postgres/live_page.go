package postgres

import (
	"strings"

	"mpcrm/internal/core/records"
)

// The initial page replaces the separate HTTP read. Later wake-ups project
// the same bounded selection at the journal head, including rows that moved
// into the page or lost access. Never replay journal values to a subscriber.
func (t *recordTx) livePage(s records.Subscription, state *records.LiveState) error {
	state.Sources = s.Sources
	if s.After == nil || s.Sources == nil || s.Refresh {
		if err := t.QueryRow(t.ctx, changeHeadSQL).Scan(&state.Cursor); err != nil {
			return err
		}
		if s.After != nil && *s.After == state.Cursor && !s.Refresh {
			return nil
		}
	} else {
		// The sources came from the previous authorized plan on this socket.
		// Keeping this check in the head query costs no extra round trip.
		args := []any{*s.After, s.Sources}
		match := "object_key=ANY($2::text[])"
		if s.ID != "" {
			match += " OR record_id=" + addArg(&args, s.ID)
		}
		var changed bool
		sql := "SELECT (" + changeHeadSQL + "), EXISTS(SELECT FROM " + recordChanges + " WHERE event_id>$1 AND (" + match + "))"
		if err := t.QueryRow(t.ctx, sql, args...).Scan(&state.Cursor, &changed); err != nil {
			return err
		}
		if !changed && *s.After <= state.Cursor {
			return nil
		}
	}
	if s.After != nil && *s.After > state.Cursor {
		state.Resync = true
		return nil
	}
	q := *s.Query
	if s.ID != "" {
		q.Limit = 1
	} else if q.Limit == 0 {
		q.Limit = records.DefaultPageSize
	}
	plan, err := t.viewPlan(s.Object, q)
	if err != nil {
		return err
	}
	if s.ID != "" {
		plan.from += " AND o.id=" + addArg(&plan.args, s.ID)
	}
	t.enableLiveRules(s.Object, &plan)
	plan.cursorProjection = s.CursorProjection
	page, err := t.pageFromSelection(s.Object, q, plan)
	if err != nil {
		return err
	}
	if s.ID != "" && len(page.Items) != 1 {
		return records.ErrNotFound
	}
	state.Page = &page
	state.UsesClock = plan.usesClock
	if plan.liveRules != nil && plan.liveRules.external {
		state.Sources = nil // a predicate may use private inputs from other objects
		return nil
	}
	state.Sources, err = t.livePageSources(s)
	return err
}

// Only skip an event if the projection is independent of its object. A nil
// result means re-evaluate on any committed change. In particular a private
// program or rule must work without disclosing its source names on the wire.
func (t *recordTx) livePageSources(s records.Subscription) ([]string, error) {
	objects := map[string]bool{}
	for key, allowed := range t.permissions {
		if allowed && key[1] == "read" {
			objects[key[0]] = true
		}
	}
	if s.ID != "" {
		delete(objects, s.Object) // the card ID is checked separately
	}
	for _, field := range s.Query.Fields {
		// Even a label-only link can change when its target is renamed.
		for _, target := range t.defs.Objects[s.Object].Relations[field].Targets {
			objects[target] = true
		}
	}
	for _, path := range s.Query.RelatedFields {
		object := s.Object
		for {
			step, tail, more := strings.Cut(path, ".")
			if !more {
				break
			}
			_, target, ok := t.cat.DisplayLink(object, step)
			if !ok {
				return nil, nil
			}
			objects[target] = true
			object, path = target, tail
		}
	}
	for field := range t.viewCalculations {
		share, err := t.canShareProgram(field.object, field.field, objects)
		if err != nil || !share {
			return nil, err
		}
	}
	if taskPrivateObject(s.Object) || objects["Task"] {
		objects["TaskList"] = true
	}
	// Empty means the card itself is the only dependency. Nil is reserved
	// for dependencies that cannot be narrowed down to a set of objects.
	if len(objects) == 0 {
		return []string{}, nil
	}
	return sortedKeys(objects), nil
}
