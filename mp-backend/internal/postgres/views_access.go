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

func (v *viewValidator) check(spec records.ViewSpec) ([]records.Ref, error) {
	if err := spec.Validate(); err != nil {
		return nil, err
	}
	t := v.tx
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
	if len(spec.Filter) == 0 {
		return nil, nil
	}
	root, err := expressions.Parse(spec.Filter, "")
	if err != nil {
		return nil, err
	}
	compiler := filterCompiler{tx: t, object: v.object, plan: &plan, args: &plan.args, joins: make(map[string]pathSource)}
	if _, err := compiler.node(root); err != nil {
		return nil, err
	}
	var refs []records.Ref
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
