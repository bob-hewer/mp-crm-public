package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

type historyRow struct {
	records.HistoryItem
	before, after historyValues
}

type historyView struct {
	t        *recordTx
	ref      records.Ref
	decision metadata.RecordAccess
	mask     metadata.RowScopes
	attrs    map[string][]metadata.Attribute
	columns  map[string]metadata.Attribute
}

// A feed grant cannot expose a field denied on the card, and an unrestricted
// card read cannot override a restricted feed grant. Match both on this row.
func (v *historyView) allowed(field, attribute string) bool {
	return v.decision.PermitsValue("read", v.mask, field, attribute) && v.decision.PermitsValue("read_feed", v.mask, field, attribute)
}

func (t *recordTx) historyView(ref records.Ref) (*historyView, error) {
	plan, err := t.changeSelection(ref)
	if err != nil {
		return nil, err
	}
	if err := t.allow(ref.Object, "read_feed"); err != nil {
		return nil, err
	}
	d := t.decisions[ref.Object]
	var scopes metadata.RowScopes
	mask := t.scopeExpr(ref.Object, d, d.RequiredScopes("read")|d.RequiredScopes("read_feed"), &plan.args)
	if err := t.QueryRow(t.ctx, "SELECT "+mask+plan.tables+plan.from, plan.args...).Scan(&scopes); err != nil {
		return nil, err
	}
	return t.historyProjection(ref, d, scopes)
}

func (t *recordTx) historyProjection(ref records.Ref, d metadata.RecordAccess, scopes metadata.RowScopes) (*historyView, error) {
	v := &historyView{t: t, ref: ref, decision: d, mask: scopes, attrs: map[string][]metadata.Attribute{}, columns: map[string]metadata.Attribute{}}
	if !v.allowed("", "") {
		return nil, records.ErrNotFound
	}
	for _, a := range t.cat.Attributes(ref.Object) {
		if string(t.defs.Objects[ref.Object].Fields[a.Field].Settings["showInFeed"]) == "false" {
			continue
		}
		if !t.cat.AttributeUse(ref.Object, a.Key).Visible || !v.allowed(a.Field, "") || !records.ReadableField(t.cat, t.actor, ref.Object, a.Field) {
			continue
		}
		if a.Kind == "result" {
			calc, ok := t.cat.Computation(ref.Object, a.Field)
			if !ok || !calc.Stored {
				continue
			}
			a.Kind = calc.Program.Result
		}
		v.attrs[a.Field] = append(v.attrs[a.Field], a)
		ft := v.fieldType(a.Field)
		if ft.Relation == "" && v.allowed(a.Field, a.Key) {
			key := a.Key
			if ft.Collection {
				key = a.Field
			}
			v.columns[key] = a
		}
	}
	return v, nil
}

func (v *historyView) fieldType(field string) metadata.FieldType {
	return v.t.defs.FieldTypes[v.t.defs.Objects[v.ref.Object].Fields[field].Type]
}

func (v *historyView) canIdentify(field string) bool {
	hasID := false
	for _, a := range v.attrs[field] {
		if a.Role == "id" {
			hasID = true
		}
		if (a.Role == "id" || a.Role == "type") && !v.allowed(field, a.Key) {
			return false
		}
	}
	return hasID && v.t.relationIdentityVisible(v.ref.Object, field, v.mask)
}

func (v *historyView) canReadActor(action string) bool {
	if action == "create" {
		return v.canIdentify("createdBy")
	}
	return v.canIdentify("updatedBy")
}

// An explicit draft UUID can be used again after a permanent purge. An old
// link must never appear to refer to the new row that now has that UUID.
type historyTarget struct {
	purge int64
	name  string
}
type historyTargets map[records.Ref]historyTarget

func (targets historyTargets) visible(ref records.Ref, eventID int64) bool {
	lastPurge, ok := targets[ref]
	return ok && eventID > lastPurge.purge
}

// Resolve historical IDs in batches under today's target permissions.
func (v *historyView) visibleTargets(rows []historyRow) (historyTargets, error) {
	wanted := map[string]map[string]bool{}
	add := func(ref records.Ref) {
		if wanted[ref.Object] == nil {
			wanted[ref.Object] = map[string]bool{}
		}
		wanted[ref.Object][ref.ID] = true
	}
	for _, row := range rows {
		if v.canReadActor(row.Action) {
			add(records.Ref{Object: "User", ID: row.ActorID})
		}
		for _, values := range []historyValues{row.before, row.after} {
			for key, refs := range values.Links {
				if !v.canIdentify(key) {
					continue
				}
				targets := v.t.defs.Objects[v.ref.Object].Relations[key].Targets
				for _, ref := range refs {
					if slices.Contains(targets, ref.Object) {
						add(ref)
					}
				}
			}
		}
	}
	visible := historyTargets{}
	t := v.t
	for object, ids := range wanted {
		if err := t.allow(object, "read"); errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
			continue
		} else if err != nil {
			return nil, err
		}
		plan := t.baseSelection(object)
		if v.ref.Object == "TaskFolder" && object == "TaskList" {
			// A guest may read the list and still lack its historical placement.
			plan.from += " AND " + t.taskPlacementVisible(&plan.args)
		}
		plan.from += " AND o.id=ANY(" + addArg(&plan.args, sortedKeys(ids)) + "::text[]::uuid[])"
		title := t.relationTitle(object)
		column := "NULL::text"
		decision := t.decisions[object]
		if title != "" {
			column = "o." + attr(title)
		}
		mask := t.scopeExpr(object, decision, decision.RequiredScopes("read"), &plan.args)
		cursor, err := t.Query(t.ctx, `SELECT o.id::text,`+column+","+mask+`, coalesce((SELECT max(event_id) FROM `+recordChanges+`
 WHERE record_id=o.id AND action='purge'),0)`+plan.tables+plan.from, plan.args...)
		if err != nil {
			return nil, err
		}
		var id string
		var lastPurge int64
		var name *string
		var scopes metadata.RowScopes
		if _, err := pgx.ForEachRow(cursor, []any{&id, &name, &scopes, &lastPurge}, func() error {
			target := historyTarget{purge: lastPurge}
			if name != nil && decision.PermitsValue("read", scopes, title, title) {
				target.name = *name
			}
			visible[records.Ref{Object: object, ID: id}] = target
			return nil
		}); err != nil {
			return nil, err
		}
	}
	return visible, nil
}

func (v *historyView) project(values historyValues, targets historyTargets, eventID int64) (map[string]any, error) {
	items := records.AuthorizedValues{}
	for key, refs := range values.Links {
		if !v.canIdentify(key) {
			continue
		}
		objects := v.t.defs.Objects[v.ref.Object].Relations[key].Targets
		items[key] = nil
		for _, ref := range refs {
			if !targets.visible(ref, eventID) || !slices.Contains(objects, ref.Object) {
				continue
			}
			item := records.Item{}
			for _, a := range v.attrs[key] {
				switch a.Role {
				case "id":
					item[a.Role] = ref.ID
				case "type":
					item[a.Role] = ref.Object
				default:
					item[a.Role] = nil
				}
			}
			items[key] = append(items[key], item)
		}
	}
	out, err := v.t.projector.ProjectFields(v.ref.Object, items, func(field, attribute string) bool {
		for _, a := range v.attrs[field] {
			if a.Key == attribute && (a.Role == "id" || a.Role == "type") {
				return v.allowed(field, attribute)
			}
		}
		return false
	})
	if err != nil {
		return nil, err
	}
	for key, raw := range values.Columns {
		a, ok := v.columns[key]
		if !ok {
			continue
		}
		value, err := jsonutil.ParseValue(raw)
		if err != nil {
			return nil, err
		}
		ft := v.fieldType(a.Field)
		if !ft.Collection {
			// A later retype can make an old scalar incompatible.
			if scalar, ok := records.QueryScalar(a.Kind, value); ok {
				out[key] = scalar
			}
			continue
		}
		collection, err := storedCollection(key, ft, v.attrs[key], value)
		if err != nil {
			continue
		}
		projected, err := v.t.projector.ProjectFields(v.ref.Object, records.AuthorizedValues{key: collection}, v.allowed)
		if err == nil {
			out[key] = projected[key]
		}
	}
	return out, nil
}

// Compare journal identities before attaching current, independently authorized labels.
// Hidden members never contribute counts or identities to a collection delta.
func (v *historyView) relationChanges(row historyRow, targets historyTargets) map[string]records.RelationChange {
	changes := map[string]records.RelationChange{}
	for key, after := range row.after.Links {
		if !v.canIdentify(key) {
			continue
		}
		before := row.before.Links[key]
		objects := v.t.defs.Objects[v.ref.Object].Relations[key].Targets
		labels := slices.ContainsFunc(v.attrs[key], func(a metadata.Attribute) bool { return a.Role == "name" && v.allowed(key, a.Key) })
		difference := func(side, other []records.Ref) []records.HistoryTarget {
			seen := make(map[records.Ref]bool, len(other))
			for _, ref := range other {
				seen[ref] = true
			}
			out := []records.HistoryTarget{}
			for _, ref := range side {
				if seen[ref] || !targets.visible(ref, row.EventID) || !slices.Contains(objects, ref.Object) {
					continue
				}
				seen[ref] = true
				target := records.HistoryTarget{Object: ref.Object, ID: ref.ID}
				if labels {
					target.Name = targets[ref].name
				}
				out = append(out, target)
			}
			return out
		}
		change := records.RelationChange{Removed: difference(before, after), Added: difference(after, before)}
		if len(change.Removed)+len(change.Added) == 0 {
			continue
		}
		ft := v.fieldType(key)
		if !ft.Collection && ft.Relation != "many" && ft.Relation != "parents" {
			change.HiddenBefore = len(before) > 0 && len(change.Removed) == 0
			change.HiddenAfter = len(after) > 0 && len(change.Added) == 0
		}
		changes[key] = change
	}
	return changes
}

func (v *historyView) item(row historyRow, targets historyTargets, q records.HistoryQuery) (records.HistoryItem, bool, error) {
	item := row.HistoryItem
	item.At = item.At.UTC()
	if !v.canReadActor(item.Action) || !targets.visible(records.Ref{Object: "User", ID: item.ActorID}, item.EventID) {
		item.ActorID = ""
	}
	if q.ActorID != "" && q.ActorID != item.ActorID {
		return item, false, nil
	}
	var err error
	item.Before, err = v.project(row.before, targets, item.EventID)
	if err != nil {
		return item, false, err
	}
	item.After, err = v.project(row.after, targets, item.EventID)
	if err != nil {
		return item, false, err
	}
	// Removing a hidden role or member can leave both sides identical. Test
	// the projected delta before filtering or deciding whether a page is full.
	item.RelationChanges = v.relationChanges(row, targets)
	_, matchesRelation := item.RelationChanges[q.Field]
	match := q.Field == "" || matchesRelation
	for key, value := range item.After {
		prior := item.Before[key]
		emptyList, list := value.([]any)
		if reflect.DeepEqual(prior, value) || prior == nil && list && len(emptyList) == 0 {
			delete(item.Before, key)
			delete(item.After, key)
			continue
		}
		match = match || q.Field == key || v.columns[key].Field == q.Field
		if logical, ok := v.t.cat.RecordInputField(v.ref.Object, key); ok && logical == q.Field {
			match = true
		}
	}
	for key := range item.Before {
		if _, ok := item.After[key]; !ok {
			delete(item.Before, key)
		}
	}
	return item, match && (item.Action != "update" || len(item.After) > 0 || len(item.RelationChanges) > 0), nil
}

// Project one journal entry under the current reader and target grants.
func (t *recordTx) projectHistoryEvent(row historyRow) (records.HistoryItem, bool, error) {
	view, err := t.historyView(records.Ref{Object: row.Object, ID: row.ID})
	if err != nil {
		return records.HistoryItem{}, false, err
	}
	targets, err := view.visibleTargets([]historyRow{row})
	if err != nil {
		return records.HistoryItem{}, false, err
	}
	// Webhooks retain their original identity-only event contract.
	item, keep, err := view.item(row, targets, records.HistoryQuery{})
	item.RelationChanges = nil
	return item, keep, err
}

func (t *recordTx) historyPage(ref records.Ref, q records.HistoryQuery, single *historyView) (records.HistoryPage, error) {
	page := records.HistoryPage{Items: []records.HistoryItem{}}
	// Narrow the stored candidates without treating this coarse filter as
	// proof that a changed role or collection member can be shown.
	columns := []string{}
	if q.Field != "" && single != nil {
		for key, a := range single.columns {
			if a.Field == q.Field || key == q.Field {
				columns = append(columns, key)
			}
		}
		if len(columns) == 0 && !single.canIdentify(q.Field) {
			return page, nil
		}
	}
	if q.Limit == 0 {
		q.Limit = 50
	}
	remaining := queryPageBytes
	var size rowSize
	encoder := json.NewEncoder(&size)
	// Fetch bounded chunks until one extra *visible* item establishes a cursor.
	const chunk = 16
	for {
		args := []any{}
		sql := "SELECT object_key,record_id::text,event_id,version,action,changed_at,actor_id::text,values_before,values_after FROM " + recordChanges + " WHERE action<>'purge'"
		if ref.Object != "" {
			sql += " AND object_key=" + addArg(&args, ref.Object)
		}
		if ref.ID != "" {
			sql += " AND record_id=" + addArg(&args, ref.ID)
		}
		if q.Before != 0 {
			sql += " AND event_id<" + addArg(&args, q.Before)
		}
		if q.Action != "" {
			sql += " AND action=" + addArg(&args, q.Action)
		}
		if q.ActorID != "" {
			sql += " AND actor_id=" + addArg(&args, q.ActorID)
		}
		if q.Field != "" {
			sql += " AND (values_after->'columns' ?| " + addArg(&args, columns) + " OR values_after->'links' ? " + addArg(&args, q.Field) + ")"
		}
		cursor, err := t.Query(t.ctx, sql+" ORDER BY event_id DESC LIMIT "+addArg(&args, chunk), args...)
		if err != nil {
			return page, err
		}
		rows, err := pgx.CollectRows(cursor, func(row pgx.CollectableRow) (historyRow, error) {
			var h historyRow
			err := row.Scan(&h.Object, &h.ID, &h.EventID, &h.Version, &h.Action, &h.At, &h.ActorID, &h.before, &h.after)
			return h, err
		})
		if err != nil {
			return page, err
		}
		views := map[records.Ref]*historyView{ref: single}
		if single == nil {
			views, err = t.auditViews(rows)
			if err != nil {
				return page, err
			}
		}
		byProjection := map[*historyView][]historyRow{}
		for _, row := range rows {
			if v := views[records.Ref{Object: row.Object, ID: row.ID}]; v != nil {
				byProjection[v] = append(byProjection[v], row)
			}
		}
		visible := map[*historyView]historyTargets{}
		for v, group := range byProjection {
			visible[v], err = v.visibleTargets(group)
			if err != nil {
				return page, err
			}
		}
		for _, row := range rows {
			q.Before = row.EventID
			v := views[records.Ref{Object: row.Object, ID: row.ID}]
			if v == nil {
				continue
			}
			item, keep, err := v.item(row, visible[v], q)
			if err != nil {
				return page, err
			}
			if !keep {
				continue
			}
			size = 0
			if err := encoder.Encode(item); err != nil {
				return page, err
			}
			remaining -= int(size) - 1
			if len(page.Items) == q.Limit || remaining < 0 {
				if len(page.Items) == 0 {
					return page, records.ErrQueryTooLarge
				}
				page.NextBefore = page.Items[len(page.Items)-1].EventID
				return page, nil
			}
			page.Items = append(page.Items, item)
		}
		if len(rows) < chunk {
			return page, nil
		}
	}
}

func (r *RecordRepository) History(ctx context.Context, p access.Principal, ref records.Ref, q records.HistoryQuery) (records.HistoryPage, error) {
	if !metadata.ValidObjectKey(ref.Object) || !records.ValidID(ref.ID) || q.Validate() != nil {
		return records.HistoryPage{}, records.ErrInvalid
	}
	var page records.HistoryPage
	err := r.run(ctx, p, func(t *recordTx) error {
		view, err := t.historyView(ref)
		if err != nil {
			return err
		}
		page, err = t.historyPage(ref, q, view)
		return err
	})
	if err != nil {
		return records.HistoryPage{}, err
	}
	return page, nil
}
