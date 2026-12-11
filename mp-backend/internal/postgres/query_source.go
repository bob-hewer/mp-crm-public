package postgres

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Resolve card values once per request. A candidate row never triggers a
// fetch of the source graph. Draft assignments remain local to this graph.
type queryInputs struct {
	graph *records.Graph
	masks map[records.Ref]metadata.RowScopes
	bound map[string]operand
}

func (t *recordTx) sourceGraph(s *records.QuerySource) (*records.Graph, error) {
	if s == nil || !records.ValidID(s.ID) {
		return nil, records.ErrInvalid
	}
	if s.Draft == nil {
		if s.DraftRevision != 0 {
			return nil, records.ErrInvalid
		}
		row, err := t.read(records.Ref{Object: s.Object, ID: s.ID})
		if err != nil {
			return nil, err
		}
		return records.NewGraph(t.cat, s.Object, row)
	}
	d := s.Draft
	if d.ID != s.ID || d.Revision != s.DraftRevision || d.Revision <= 0 || len(d.Conflicts) > 0 {
		return nil, records.ErrVersionConflict
	}
	input, err := records.CommandGraph(t.cat, records.Node{ID: s.ID, Object: s.Object, Values: d.Values}, d.Related)
	if err != nil {
		return nil, err
	}
	return t.workingGraph(input)
}

func (c *filterCompiler) source(key string) (operand, error) {
	t := c.tx
	if c.inputs == nil {
		graph, err := t.sourceGraph(c.plan.source)
		if err != nil {
			return operand{}, err
		}
		c.inputs = &queryInputs{graph: graph, masks: map[records.Ref]metadata.RowScopes{}, bound: map[string]operand{}}
	}
	in := c.inputs
	if v, ok := in.bound[key]; ok {
		return v, nil
	}
	path, err := expressions.ResolvePath(t.cat, c.plan.source.Object, key)
	if err != nil {
		path, err = expressions.ResolveCollection(t.cat, c.plan.source.Object, key)
	}
	if err != nil {
		return operand{}, err
	}
	value, err := in.value(t, path)
	if err != nil {
		return operand{}, err
	}
	cast := elementCast[path.Kind]
	if strings.HasSuffix(path.Kind, "[]") {
		data, err := json.Marshal(value)
		if err != nil {
			return operand{}, err
		}
		value, cast = string(data), "jsonb"
	} else if value != nil {
		normalized, ok := records.QueryScalar(path.Kind, value)
		if !ok {
			return operand{}, records.ErrInvalid
		}
		value = fmt.Sprint(normalized)
	}
	if cast == "" {
		return operand{}, records.ErrInvalid
	}
	arg := addArg(c.args, value) + "::text::" + cast
	v := operand{arg, "TRUE", path.Kind}
	in.bound[key] = v
	return v, nil
}

func (in *queryInputs) check(t *recordTx, r *records.Record, a metadata.Attribute) error {
	ref := r.Ref()
	mask, ok := in.masks[ref]
	if !ok {
		var err error
		mask, _, err = t.draftReadScope(in.graph, r)
		if err != nil {
			return err
		}
		in.masks[ref] = mask
	}
	use := t.cat.AttributeUse(ref.Object, a.Key)
	if !use.Visible || !use.Filterable || !records.ReadableField(t.cat, t.actor, ref.Object, a.Field) || !t.decisions[ref.Object].PermitsValue("read", mask, a.Field, a.Key) {
		return records.ErrForbidden
	}
	return nil
}

func (in *queryInputs) value(t *recordTx, path expressions.Path) (any, error) {
	g := in.graph
	rec := g.Root()
	for _, step := range path.Steps {
		if err := in.check(t, rec, step.Link); err != nil {
			return nil, err
		}
		refs, err := g.Links(rec.Ref(), step.Link.Field)
		if err != nil || len(refs) > 1 {
			return nil, records.ErrInvalid
		}
		if len(refs) == 0 {
			if strings.HasSuffix(path.Kind, "[]") {
				return []any{}, nil
			}
			return nil, nil
		}
		next, ok := g.Lookup(refs[0])
		if !ok {
			row, err := t.read(refs[0])
			if err != nil {
				return nil, err
			}
			next, err = g.Track(step.Target, row)
			if err != nil {
				return nil, err
			}
		}
		rec = next
	}
	a := path.Attribute
	if err := in.check(t, rec, a); err != nil {
		return nil, err
	}
	if a.Storage == "reference" {
		refs, err := g.Links(rec.Ref(), a.Field)
		if err != nil {
			return nil, err
		}
		if path.Projection != nil {
			return in.projectMembers(t, refs, *path.Projection)
		}
		ids := make([]string, 0, len(refs))
		for _, ref := range refs {
			ids = append(ids, ref.ID)
		}
		return ids, nil
	}
	if strings.HasSuffix(path.Kind, "[]") {
		value, _, err := g.Value(rec.Ref(), a.Field)
		if err != nil {
			return nil, err
		}
		items := value.Items()
		list := make([]any, 0, len(items))
		for _, item := range items {
			list = append(list, item[a.Role])
		}
		return list, nil
	}
	return rec.Current()[a.Key], nil
}

// A projected collection yields at most one scalar per visible member. Batch
// each step over stored rows. A tracked row instead contributes its current
// graph value, including any pending assignments in the private draft.
func (in *queryInputs) projectMembers(t *recordTx, refs []records.Ref, path expressions.Path) ([]any, error) {
	for _, step := range path.Steps {
		ids, err := in.memberValues(t, refs, step.Object, step.Link)
		if err != nil {
			return nil, err
		}
		refs = make([]records.Ref, 0, len(ids))
		for _, value := range ids {
			id, ok := value.(string)
			if !ok || !records.ValidID(id) {
				return nil, records.ErrInvalid
			}
			refs = append(refs, records.Ref{Object: step.Target, ID: id})
		}
	}
	return in.memberValues(t, refs, path.Object, path.Attribute)
}

func (in *queryInputs) memberValues(t *recordTx, refs []records.Ref, object string, a metadata.Attribute) ([]any, error) {
	if err := t.allow(object, "read"); err != nil {
		return nil, err
	}
	// Check eligibility even if the collection is empty. Per-row grants are
	// applied below by the graph checks or the standard projection.
	var args []any
	if _, err := t.queryVisibility(object, a, &args); err != nil {
		return nil, err
	}
	values := make([]any, 0, len(refs))
	var ids []string
	for _, ref := range refs {
		if ref.Object != object {
			return nil, records.ErrInvalid
		}
		rec, ok := in.graph.Lookup(ref)
		if !ok {
			ids = append(ids, ref.ID)
			continue
		}
		if err := in.check(t, rec, a); err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				continue
			}
			return nil, err
		}
		if a.Storage == "reference" {
			links, err := in.graph.Links(ref, a.Field)
			if err != nil || len(links) > 1 {
				return nil, records.ErrInvalid
			}
			if len(links) == 1 {
				values = append(values, links[0].ID)
			}
			continue
		}
		if value := rec.Current()[a.Key]; value != nil {
			normalized, ok := records.QueryScalar(a.Kind, value)
			if !ok {
				return nil, records.ErrInvalid
			}
			values = append(values, normalized)
		}
	}
	if len(ids) > 0 {
		plan := t.baseSelection(object)
		plan.fields = map[string]bool{a.Field: true}
		plan.from += " AND o.id=ANY(" + addArg(&plan.args, ids) + "::text[]::uuid[])"
		rows, err := t.loadSelection(object, &plan, false)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			if value := row.Values[a.Key]; value != nil {
				values = append(values, value)
			}
		}
	}
	return values, nil
}
