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
	graph   *records.Graph
	masks   map[records.Ref]metadata.RowScopes
	bound   map[string]operand
	preview *ruleInputs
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
	input, _, err := t.normalizedDraftGraph(records.Node{ID: s.ID, Object: s.Object, Values: d.Values}, d.Related, nil)
	if err != nil {
		return nil, err
	}
	return t.workingGraph(input)
}

func (t *recordTx) newQueryInputs(graph *records.Graph, source *records.QuerySource) *queryInputs {
	inputs := &queryInputs{graph: graph, masks: map[records.Ref]metadata.RowScopes{}, bound: map[string]operand{}}
	if source.Draft != nil {
		inputs.preview = t.ruleInputs(graph)
	}
	return inputs
}

func (c *filterCompiler) source(key string) (operand, error) {
	t := c.tx
	if c.inputs == nil {
		graph, err := t.sourceGraph(c.plan.source)
		if err != nil {
			return operand{}, err
		}
		c.inputs = t.newQueryInputs(graph, c.plan.source)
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
	c.plan.usesClock = c.plan.usesClock || t.cat.PathUsesClock(path)
	value, err := in.value(t, path)
	guard := "TRUE"
	if err == errUnavailablePath {
		// Use the same SQL guard as a failed typed join on a candidate.
		// A false guard yields unknown, including under NOT and isNull.
		guard = "FALSE"
		if strings.HasSuffix(path.Kind, "[]") {
			value = []any{}
		}
	} else if err != nil {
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
	v := operand{arg, guard, path.Kind}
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
	permitted, err := t.queryPermits(ref.Object, a)
	if err != nil {
		if errors.Is(err, records.ErrInvalid) {
			return records.ErrForbidden
		}
		return err
	}
	if !permitted(mask) {
		return records.ErrForbidden
	}
	if a.Storage == "derived" && in.preview == nil {
		if _, ok := r.Current()[a.Key]; !ok {
			return records.ErrInvalid
		}
	}
	return nil
}

// A display projection omits inaccessible targets. Before interpreting
// an empty single link as null, check the physical edge and graph edits.
// Otherwise a hidden source would match a candidate with no link.
func (in *queryInputs) sourceLinks(t *recordTx, rec *records.Record, field string) ([]records.Ref, error) {
	ref := rec.Ref()
	refs, err := in.graph.Links(ref, field)
	if err != nil || len(refs) != 0 || rec.IsDraft() || !t.cat.SingularLink(ref.Object, field) {
		return refs, err
	}
	stored, err := t.members(ref, field)
	if err != nil || len(stored) == 0 {
		return nil, err
	}
	refs, err = in.graph.LinksFrom(ref, field, stored)
	if err == nil && len(refs) > 0 {
		return nil, errUnavailablePath
	}
	return refs, err
}

func (in *queryInputs) value(t *recordTx, path expressions.Path) (any, error) {
	g := in.graph
	rec := g.Root()
	for _, step := range path.Steps {
		if err := in.check(t, rec, step.Link); err != nil {
			return nil, err
		}
		refs, err := in.sourceLinks(t, rec, step.Link.Field)
		if err != nil {
			return nil, err
		}
		if len(refs) > 1 {
			return nil, records.ErrInvalid
		}
		if len(refs) == 0 {
			if strings.HasSuffix(path.Kind, "[]") {
				return []any{}, nil
			}
			return nil, nil
		}
		if refs[0].Object != step.Target {
			return nil, errUnavailablePath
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
		refs, err := in.sourceLinks(t, rec, a.Field)
		if err != nil {
			return nil, err
		}
		if a.Kind == "objectType" {
			visible, err := in.visibleTypes(t, refs)
			if err != nil {
				return nil, err
			}
			if path.Kind == "objectType" && len(visible) != len(refs) {
				return nil, errUnavailablePath
			}
			return objectTypes(path.Kind, visible)
		}
		narrowed := make([]records.Ref, 0, len(refs))
		for _, ref := range refs {
			if ref.Object == path.Target {
				narrowed = append(narrowed, ref)
			}
		}
		if path.Projection != nil {
			if path.Index == nil {
				return in.projectMembers(t, narrowed, *path.Projection)
			}
			ids, err := in.memberValues(t, narrowed, path.Target, nil)
			if err != nil || *path.Index >= len(ids) {
				return nil, err
			}
			ref := records.Ref{Object: path.Target, ID: ids[*path.Index].(string)}
			values, err := in.projectMembers(t, []records.Ref{ref}, *path.Projection)
			if err != nil {
				return nil, err
			}
			if len(values) == 0 {
				return nil, errUnavailablePath
			}
			return values[0], nil
		}
		return in.memberValues(t, narrowed, path.Target, nil)
	}
	if strings.HasSuffix(path.Kind, "[]") {
		_, ft, _ := t.cat.RecordField(path.Object, a.Field)
		if len(ft.Attributes) > 1 {
			return projectedRole(rec.Current()[a.Field], a.Role)
		}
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
	return in.scalar(rec, a)
}

func (in *queryInputs) scalar(rec *records.Record, a metadata.Attribute) (any, error) {
	if in.preview != nil && in.preview.t.cat.HasComputation(rec.Ref().Object, a.Field) {
		ref := rec.Ref()
		if err := in.preview.load([]records.Ref{ref}); err != nil {
			return nil, err
		}
		return in.preview.computedAttribute(ref, a.Field, a.Key)
	}
	return rec.Current()[a.Key], nil
}

// A projected collection yields at most one scalar per visible member. Batch
// each step over stored rows. A tracked row instead contributes its current
// graph value, including any pending assignments in the private draft.
func (in *queryInputs) projectMembers(t *recordTx, refs []records.Ref, path expressions.Path) ([]any, error) {
	// Carry a missing single link as a blank slot through every suffix.
	for _, step := range path.Steps {
		ids, err := in.memberValues(t, refs, step.Object, &step.Link)
		if err != nil {
			return nil, err
		}
		refs = make([]records.Ref, 0, len(ids))
		for _, value := range ids {
			if value == nil {
				refs = append(refs, records.Ref{Object: step.Target})
				continue
			}
			id, ok := value.(string)
			if !ok || !records.ValidID(id) {
				return nil, records.ErrInvalid
			}
			refs = append(refs, records.Ref{Object: step.Target, ID: id})
		}
	}
	return in.memberValues(t, refs, path.Object, &path.Attribute)
}

// A nil attribute selects the IDs of visible members. Only actual SQL NULLs
// and unset, readable draft fields are blanks. A hidden value emits no row.
func (in *queryInputs) memberValues(t *recordTx, refs []records.Ref, object string, a *metadata.Attribute) ([]any, error) {
	if !t.cat.ObjectUse(object).Filterable {
		return nil, records.ErrInvalid
	}
	if err := t.allow(object, "read"); err != nil {
		return nil, err
	}
	plan := t.baseSelection(object)
	column := "o.id"
	if a != nil {
		guard, err := t.visibleAt(object, *a, plan.mask, &plan.args)
		if err != nil {
			return nil, err
		}
		source := pathSource{alias: "o"}
		if a.Kind == "objectType" {
			compiler := filterCompiler{tx: t, plan: &plan, args: &plan.args, joins: make(map[string]pathSource)}
			source, guard, err = compiler.bindObjectType(source, guard, object, *a)
			if err != nil {
				return nil, err
			}
		}
		plan.from += " AND " + guard
		column, err = t.queryColumn(object, *a, source.alias)
		if err != nil {
			return nil, err
		}
	}
	// Draft values and stored rows arrive separately. Keep the order and
	// multiplicity of the authorized input, independent of the SQL plan.
	byID := make(map[string]any, len(refs))
	var ids []string
	var typeRefs []records.Ref
	owners := map[records.Ref][]string{}
	for _, ref := range refs {
		if ref.ID == "" {
			byID[""] = nil
			continue
		}
		if ref.Object != object {
			return nil, records.ErrInvalid
		}
		rec, ok := in.graph.Lookup(ref)
		// Read a stored FK before target projection. An inaccessible target
		// must not look like a missing link to COUNTBLANK.
		preview := a != nil && in.preview != nil && t.cat.HasComputation(object, a.Field)
		if !ok || (!preview && !rec.IsDraft() && (a == nil || !rec.IsAssigned(a.Key))) {
			ids = append(ids, ref.ID)
			continue
		}
		var err error
		if a == nil {
			_, _, err = t.draftReadScope(in.graph, rec)
		} else {
			err = in.check(t, rec, *a)
		}
		if err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				continue
			}
			return nil, err
		}
		if a == nil {
			byID[ref.ID] = ref.ID
			continue
		}
		if a.Storage == "reference" {
			links, err := in.graph.Links(ref, a.Field)
			if err != nil || len(links) > 1 {
				return nil, records.ErrInvalid
			}
			if len(links) == 0 {
				byID[ref.ID] = nil
			} else if a.Kind == "objectType" {
				typeRefs = append(typeRefs, links[0])
				owners[links[0]] = append(owners[links[0]], ref.ID)
			} else {
				byID[ref.ID] = links[0].ID
			}
			continue
		}
		value, err := in.scalar(rec, *a)
		if err != nil {
			return nil, err
		}
		if value != nil {
			value, ok = records.QueryScalar(a.Kind, value)
			if !ok {
				return nil, records.ErrInvalid
			}
		}
		byID[ref.ID] = value
	}
	if len(typeRefs) > 0 {
		visible, err := in.visibleTypes(t, typeRefs)
		if err != nil {
			return nil, err
		}
		for _, r := range visible {
			for _, id := range owners[r] {
				byID[id] = r.Object
			}
		}
	}
	if len(ids) > 0 {
		plan.from += " AND o.id=ANY(" + addArg(&plan.args, ids) + "::text[]::uuid[])"
		rows, err := t.Query(t.ctx, "SELECT o.id::text,"+column+"::text"+plan.tables+plan.from, plan.args...)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			var value *string
			if err := rows.Scan(&id, &value); err != nil {
				return nil, err
			}
			if value == nil {
				byID[id] = nil
			} else {
				byID[id] = *value
			}
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	values := make([]any, 0, len(refs))
	for _, ref := range refs {
		if v, visible := byID[ref.ID]; visible {
			values = append(values, v)
		}
	}
	return values, nil
}
