package postgres

import (
	"crypto/sha256"
	"encoding/json"
	"strings"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/records"
)

// The initial page replaces the separate HTTP read. Later wake-ups project
// the same bounded selection at the journal head, including rows that moved
// into the page or lost access. Never replay journal values to a subscriber.
func (t *recordTx) livePage(s records.Subscription, state *records.LiveState) error {
	state.Sources = s.Sources
	state.Window = s.Window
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
	state.Window = nil
	// Account creation and API identities can insert User rows outside
	// the record journal. Its head cannot validate that particular list.
	if s.ID == "" && s.Object != "User" && q.IncludeTotal && q.Cursor == "" && !plan.usesClock && !s.Refresh &&
		(plan.liveRules == nil || !plan.liveRules.external) {
		plan.liveWindow = t.listWindow(s, state, plan)
		if plan.liveWindow != nil && plan.liveWindow.Total >= 0 {
			q.IncludeTotal = false
		}
	}
	page, err := t.pageFromSelection(s.Object, q, plan)
	if err != nil {
		return err
	}
	if s.ID != "" && len(page.Items) != 1 {
		return records.ErrNotFound
	}
	if s.ID != "" && s.After != nil && *s.After < state.Cursor {
		state.Relations, err = t.liveRelationChanges(s.Object, page.Items[0], *s.After)
		if err != nil {
			return err
		}
	}
	if w := plan.liveWindow; w != nil {
		if page.Total != nil {
			w.Total = *page.Total
		} else {
			page.Total = &w.Total
		}
		state.Window = w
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

// A member edit can affect a table's cells, order or totals without changing
// the card projection. Only join the journal to identities the current reader
// can open. A label, or an ID without its permitted type, is insufficient.
func (t *recordTx) liveRelationChanges(object string, card records.Row, after int64) ([]string, error) {
	var ids, fields []string
	for field, value := range card.Values {
		if _, ok := t.defs.Objects[object].Relations[field]; !ok {
			continue
		}
		items, _ := value.([]any)
		for _, raw := range items {
			link, _ := raw.(map[string]any)
			if id, _ := link["id"].(string); id != "" && link["canOpen"] == true {
				ids = append(ids, id)
				fields = append(fields, field)
			}
		}
	}
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := t.Query(t.ctx, `SELECT DISTINCT m.field
 FROM unnest($1::text[], $2::text[]) AS m(id, field)
 JOIN `+recordChanges+` h ON h.record_id=m.id::uuid
 WHERE h.event_id>$3 ORDER BY m.field`, ids, fields, after)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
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

// Only reuse the count and sort positions on the same journal head and
// authorization snapshot. Projection columns and page length do not affect
// membership. A fresh query plan still validates every requested field.
func (t *recordTx) listWindow(s records.Subscription, state *records.LiveState, plan selection) *records.LiveWindow {
	key, err := json.Marshal([]any{state.Revision, state.ACL, state.Cursor, t.actor, t.membership,
		s.Object, plan.tables, plan.from, plan.args, s.Query.Sort})
	if err != nil {
		return nil
	}
	w := &records.LiveWindow{Selection: sha256.Sum256(key), Total: -1}
	if old := s.Window; old != nil && old.Selection == w.Selection {
		w.Total = old.Total
		// A virtual scroll often overlaps the previous window. Seek to its
		// nearest preceding anchor and skip only the remaining rows.
		for _, a := range []records.LiveAnchor{old.Start, old.Middle, old.End} {
			if a.Offset <= s.Query.LiveOffset && a.Offset > w.Start.Offset {
				w.Start = a
			}
		}
	}
	return w
}
