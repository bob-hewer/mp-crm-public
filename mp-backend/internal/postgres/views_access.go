package postgres

import (
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// Compile with the ordinary query policy, but never execute the selection.
// Recheck the whole definition per reader, including hidden table columns.
// Keep one description per field when many views reuse the same columns.
type viewValidator struct {
	tx      *recordTx
	object  string
	attrs   map[string][]metadata.Attribute
	columns map[string]bool
}

// Named boards and aggregate boards use the same keys as personal
// preferences. A shared display never grants access to the source itself.
func (v *viewValidator) taskBoard(key string) ([]records.Ref, error) {
	if v.object != "Task" || v.tx.actor.KeyID != "" {
		return nil, records.ErrInvalid
	}
	target, id := "TaskBoard", key
	if scope, aggregate := strings.CutPrefix(key, "task:boards:"); aggregate {
		switch scope {
		case "inbox", "all", "mine", "unassigned", "today", "week", "overdue":
			return nil, nil
		}
		if object, crm := strings.CutPrefix(scope, "crm-"); crm && taskBoardObject(v.tx.cat, object) {
			return nil, v.tx.allow(object, "read")
		}
		target, id = "TaskList", scope
	}
	if !records.ValidID(id) {
		return nil, records.ErrInvalid
	}
	if err := v.tx.allow(target, "read"); err != nil {
		return nil, err
	}
	return []records.Ref{{Object: target, ID: id}}, nil
}

// The binding is personal and immutable. Reuse the board scope checks
// for the fixed task tabs so a hidden list cannot leak through its key.
func (v *viewValidator) builtin(key string) ([]records.Ref, error) {
	if v.tx.actor.KeyID != "" {
		return nil, records.ErrInvalid
	}
	switch key {
	case "table", "calendar", "board":
		return nil, nil
	}
	if name, ok := strings.CutPrefix(key, "pipeline:"); ok {
		m := v.tx.pipelines[v.object]
		if m != nil && name != "" && m.Select(name) != nil {
			return nil, nil
		}
	}
	for _, prefix := range []string{"task:list:", "task:assignee:", "task:week:", "task:calendar:"} {
		if scope, ok := strings.CutPrefix(key, prefix); ok {
			return v.taskBoard("task:boards:" + scope)
		}
	}
	return nil, records.ErrInvalid
}

// Dedicated task tabs and administration directories persist their own
// selections. They do not turn a service into an ordinary CRM view source.
func (t *recordTx) supportsViews(object string) bool {
	return t.cat.ObjectType(object) != metadata.SystemObject || object == "Task" || !t.cat.ObjectUse(object).ServiceOnly
}

func (v *viewValidator) check(spec records.ViewSpec) ([]records.Ref, error) {
	if err := spec.Validate(); err != nil {
		return nil, err
	}
	t := v.tx
	if t.cat.ObjectType(v.object) == metadata.SystemObject {
		if !t.supportsViews(v.object) {
			return nil, records.ErrInvalid
		}
		if v.object == "Task" {
			if !spec.SmartFilter && spec.TaskBoard == "" && !strings.HasPrefix(spec.Builtin, "task:") {
				return nil, records.ErrInvalid
			}
		} else if spec.Builtin != "table" && !spec.SmartFilter {
			// Older directory tables store their column layout without a
			// builtin key. Keep personal layouts usable during system transfer.
			if spec.Builtin != "" || spec.Scope != records.PersonalView || len(spec.Columns) == 0 || len(spec.Filter) != 0 || len(spec.Display) != 0 {
				return nil, records.ErrInvalid
			}
		}
	}
	if len(spec.Columns) > 0 && v.attrs == nil {
		v.attrs = make(map[string][]metadata.Attribute)
		v.columns = make(map[string]bool)
		for _, a := range t.cat.Attributes(v.object) {
			v.attrs[a.Field] = append(v.attrs[a.Field], a)
		}
	}
	for _, col := range spec.Columns {
		if len(v.attrs[col.Field]) == 0 {
			return nil, records.ErrInvalid
		}
		if _, ok := v.columns[col.Field]; !ok {
			field, err := t.describeRecordField(v.object, col.Field, v.attrs[col.Field], false)
			if err != nil {
				return nil, err
			}
			v.columns[col.Field] = len(field.Attributes) > 0
		}
		if !v.columns[col.Field] {
			return nil, records.ErrInvalid
		}
	}
	plan := t.baseSelection(v.object)
	if len(spec.Sort) > 0 {
		if _, err := t.queryOrder(v.object, records.Query{Sort: spec.Sort}, &plan); err != nil {
			return nil, err
		}
	}
	var refs []records.Ref
	var err error
	if spec.Builtin != "" {
		refs, err = v.builtin(spec.Builtin)
	} else if spec.TaskBoard != "" {
		refs, err = v.taskBoard(spec.TaskBoard)
	}
	if err != nil {
		return nil, err
	}
	if len(spec.Filter) == 0 {
		return refs, nil
	}
	root, err := expressions.Parse(spec.Filter, "")
	if err != nil {
		return nil, err
	}
	compiler := filterCompiler{tx: t, object: v.object, plan: &plan, args: &plan.args, joins: make(map[string]pathSource)}
	if _, err := compiler.node(root); err != nil {
		return nil, err
	}
	v.collectLinks(root, &refs)
	return refs, nil
}

// Only called on a checked view. Edit the original structured filter so that
// formulas, parameters and number literals survive without AST expansion.
func (t *recordTx) viewTagFilter(object string, filter json.RawMessage, toNames bool) (json.RawMessage, error) {
	if len(filter) == 0 {
		return filter, nil
	}
	root, err := jsonutil.ParseObject(filter)
	if err != nil {
		return nil, records.ErrInvalid
	}
	changed := false
	var visit func(map[string]any) error
	visit = func(node map[string]any) error {
		args, _ := node["args"].([]any)
		for _, raw := range args {
			child, _ := raw.(map[string]any)
			if err := visit(child); err != nil {
				return err
			}
		}
		value, literal := node["value"].(string)
		if !literal || node["op"] != "contains" && node["op"] != "notContains" {
			return nil
		}
		field, _ := node["field"].(string)
		path, err := expressions.ResolveCollection(t.cat, object, field)
		if err != nil || path.Attribute.Field != t.cat.TagField(path.Object) {
			return nil
		}
		catalog, err := t.tagCatalog()
		if err != nil {
			return err
		}
		changed = true
		if toNames {
			for _, item := range catalog.Items {
				if item.Key == value {
					node["value"] = item.Label
					return nil
				}
			}
		} else if item, ok := catalog.FindLabel(value); ok {
			node["value"] = item.Key
			return nil
		}
		return records.ErrInvalid
	}
	if err := visit(root); err != nil {
		return nil, err
	}
	if !changed {
		return filter, nil
	}
	data, err := json.Marshal(root)
	if err != nil {
		return nil, err
	}
	// A translated filter must still fit the limits of a query.
	if _, err := expressions.Parse(data, ""); err != nil {
		return nil, err
	}
	return data, nil
}

// The predicate alone can safely test an unknown UUID. Publishing it as a
// literal also discloses a record identity, so check that row's visibility.
func (v *viewValidator) collectLinks(n *expressions.Node, refs *[]records.Ref) {
	for _, child := range n.Args {
		v.collectLinks(child, refs)
	}
	id, ok := n.Value.(string)
	if !ok || !records.ValidID(id) {
		return
	}
	var target string
	switch n.Op {
	case "has":
		key, typed, _ := strings.Cut(n.Field, ":")
		b, _ := v.tx.cat.RelationBinding(v.object, key)
		target = b.TargetObject
		if typed != "" {
			target = typed
		}
	case "contains", "notContains":
		path, err := expressions.ResolveCollection(v.tx.cat, v.object, n.Field)
		if err == nil && path.Kind == "uuid[]" && path.Projection == nil {
			target = path.Target
		}
	}
	if target != "" {
		*refs = append(*refs, records.Ref{Object: target, ID: id})
	}
}

// Batch literal checks per target object, including its current lifecycle
// and read scopes. No per-view record hydration or count is needed.
func (t *recordTx) visibleViewLinks(refs map[string]map[string]bool) error {
	for target, ids := range refs {
		plan := t.baseSelection(target)
		where := plan.from + " AND o.id=ANY(" + addArg(&plan.args, sortedKeys(ids)) + "::text[]::uuid[])"
		rows, err := t.Query(t.ctx, "SELECT o.id::text"+plan.tables+where, plan.args...)
		if err != nil {
			return err
		}
		var id string
		_, err = pgx.ForEachRow(rows, []any{&id}, func() error { ids[id] = true; return nil })
		if err != nil {
			return err
		}
	}
	return nil
}

// Hide a stale or unauthorized definition as a whole. Removing individual
// nodes could broaden the saved selection or reverse the meaning of NOT.
func (t *recordTx) visibleViews(object string, items []records.SavedView) ([]records.SavedView, error) {
	checker := viewValidator{tx: t, object: object}
	all := map[string]map[string]bool{}
	inputs := map[string][]records.Ref{}
	for _, view := range items {
		refs, err := checker.check(view.ViewSpec)
		if errors.Is(err, records.ErrInvalid) || errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		inputs[view.ID] = refs
		for _, ref := range refs {
			if all[ref.Object] == nil {
				all[ref.Object] = map[string]bool{}
			}
			all[ref.Object][ref.ID] = false
		}
	}
	if err := t.visibleViewLinks(all); err != nil {
		return nil, err
	}
	out := make([]records.SavedView, 0, len(items))
	for _, view := range items {
		refs, ok := inputs[view.ID]
		for _, ref := range refs {
			ok = ok && all[ref.Object][ref.ID]
		}
		if ok {
			out = append(out, view)
		}
	}
	return out, nil
}

// The browser owns the display format. Keep view references out of opaque
// preference documents when crossing scopes. Only color rules may refer to
// other definitions. Publishing and delivering a copy both require shared predicates.
func (t *recordTx) checkViewDisplay(object string, spec records.ViewSpec) error {
	if len(spec.Display) == 0 {
		return nil
	}
	display, err := jsonutil.ParseObject(spec.Display)
	if err != nil || t.actor.KeyID != "" || spec.TaskBoard != "" && display["mode"] != "board" {
		return records.ErrInvalid
	}
	var ids []string
	for key, value := range display {
		if key == "tableColors" || key == "boardColors" {
			refs, err := displayColors(value)
			if err != nil {
				return err
			}
			ids = append(ids, refs...)
		} else if !validDisplaySetting(key, value) {
			return records.ErrInvalid
		}
	}
	if len(ids) == 0 {
		return nil
	}
	items, err := t.listViews(object, false, ids, nil)
	if err != nil {
		return err
	}
	visible := make(map[string]bool)
	for _, item := range items {
		visible[item.ID] = (item.Scope == records.SharedView || spec.Scope == records.PersonalView) && len(item.Filter) != 0
	}
	for _, id := range ids {
		if !visible[id] {
			return records.ErrInvalid
		}
	}
	return nil
}
