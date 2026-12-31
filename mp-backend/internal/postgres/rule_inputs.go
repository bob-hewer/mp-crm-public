package postgres

import (
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// A rule sees a single snapshot. Before and after a graph save use different
// instances. Draft previews overlay their assignments on the authorized rows.
type ruleInputs struct {
	// Detail pages can omit a hint on one row without losing the hints on
	// other rows. A mutation or draft still requires complete inputs.
	page                bool
	batchLinks          bool
	t                   *recordTx
	draft               *records.Graph
	writing             *recordGraph
	values              map[records.Ref]map[string]any
	members             map[endpoint][]records.Ref
	masks               map[records.Ref]metadata.RowScopes
	computed            map[endpoint]map[string]any
	calculationFailures map[endpoint]error
	numbers             map[endpoint]int64
}

func (t *recordTx) ruleInputs(draft *records.Graph) *ruleInputs {
	return &ruleInputs{t: t, draft: draft, values: map[records.Ref]map[string]any{}, members: map[endpoint][]records.Ref{}, masks: map[records.Ref]metadata.RowScopes{}}
}

func (in *ruleInputs) load(refs []records.Ref) error {
	pending := map[string]map[string]bool{}
	for _, ref := range refs {
		if _, ok := in.values[ref]; ok {
			continue
		}
		if in.draft != nil {
			if rec, ok := in.draft.Lookup(ref); ok && rec.IsDraft() {
				mask, _, err := in.t.draftReadScope(in.draft, rec)
				if err != nil {
					return err
				}
				in.masks[ref] = mask
				in.values[ref] = rec.Current()
				if err := in.loadReserved(ref); err != nil {
					return err
				}
				continue
			}
		}
		if pending[ref.Object] == nil {
			pending[ref.Object] = map[string]bool{}
		}
		pending[ref.Object][ref.ID] = true
	}
	for _, object := range sortedKeys(pending) {
		// Read and authorize tracked existing nodes with the rest of the
		// object batch. Their projected versions fence the pending edits.
		ids := sortedKeys(pending[object])
		rows, err := in.t.readMany(object, ids)
		if in.page && (errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound)) {
			continue
		}
		if err != nil {
			return err
		}
		if !in.page && len(rows) != len(pending[object]) {
			return records.ErrForbidden
		}
		masks, err := in.t.readableTrackedRows(object, ids)
		if err != nil {
			return err
		}
		for _, row := range rows {
			ref := records.Ref{Object: object, ID: row.ID}
			in.masks[ref] = masks[row.ID]
			if in.draft != nil {
				if rec, ok := in.draft.Lookup(ref); ok {
					if rec.Version() != row.Version {
						return records.ErrVersionConflict
					}
					maps.Copy(row.Values, rec.Assignments())
				}
			}
			in.values[ref] = row.Values
			// A historical computation warning is already access-filtered. Preserve
			// it separately from omitted (unreadable) attributes until a draft
			// actually selects this member.
			if in.draft != nil {
				for _, warning := range row.Warnings {
					var failure error
					switch warning.Code {
					case "calculation_failed":
						failure = records.ErrInvalid
					case "calculation_division_by_zero":
						failure = expressions.ErrDivisionByZero
					case "calculation_overflow":
						failure = expressions.ErrCalculationOverflow
					default:
						continue
					}
					if in.calculationFailures == nil {
						in.calculationFailures = map[endpoint]error{}
					}
					in.calculationFailures[endpoint{ref, warning.Field}] = failure
				}
			}
		}
	}
	return nil
}

// An omitted key on a persisted row is inaccessible. An unassigned field
// on a new graph node can be an accessible null, subject to proposed scopes.
func (in *ruleInputs) available(ref records.Ref, field, attribute string) bool {
	if mask, ok := in.masks[ref]; ok {
		return records.ReadableField(in.t.cat, in.t.actor, ref.Object, field) && in.t.cat.AttributeUse(ref.Object, attribute).Visible && in.t.decisions[ref.Object].PermitsValue("read", mask, field, attribute)
	}
	_, ok := in.values[ref][attribute]
	return ok
}

const maxRuleLinks = 500

// An incomplete membership cannot prove a rule false. Writes fail closed.
// A detail read can still display the card without this particular hint.
var errRuleLinkLimit = fmt.Errorf("%w: too many members for a field rule", records.ErrInvalid)

// Fetch the next relation hop once for the current frontier. A second hop
// can discover more anchors of the same type. Never infer completeness from
// display links, which omit the identities of inaccessible targets.
func (in *ruleInputs) pageLinks(ep endpoint) ([]records.Ref, error) {
	if _, known := in.members[ep]; !known {
		var ids []string
		for r := range in.values {
			if r.Object == ep.anchor.Object {
				if _, loaded := in.members[endpoint{r, ep.field}]; !loaded && in.linkAllowed(r, ep.field) {
					ids = append(ids, r.ID)
				}
			}
		}
		b, ok := in.t.cat.RelationBinding(ep.anchor.Object, ep.field)
		if !ok {
			return nil, records.ErrInvalid
		}
		byAnchor, err := in.t.membersByAnchor(ids, b)
		if err != nil {
			return nil, err
		}
		var targets []records.Ref
		for _, id := range ids {
			refs := byAnchor[id]
			in.members[endpoint{records.Ref{Object: ep.anchor.Object, ID: id}, ep.field}] = refs
			if len(refs) <= maxRuleLinks {
				targets = append(targets, refs...)
			}
		}
		if err := in.load(targets); err != nil {
			return nil, err
		}
	}
	refs := in.members[ep]
	if len(refs) > maxRuleLinks {
		return nil, errRuleLinkLimit
	}
	for _, ref := range refs {
		if _, ok := in.values[ref]; !ok {
			return nil, records.ErrForbidden
		}
	}
	return refs, nil
}

// Disclosing a warning or its cause still requires the complete field.
func (in *ruleInputs) fieldReadable(ref records.Ref, field string) bool {
	_, ft, ok := in.t.cat.RecordField(ref.Object, field)
	for _, a := range ft.Attributes {
		if !in.available(ref, field, field+a.Suffix) {
			return false
		}
	}
	return ok
}

// Like the SQL picker, traverse the ID and any polymorphic discriminator.
// The derived display name is independent of the target's predicate inputs.
func (in *ruleInputs) linkAllowed(ref records.Ref, field string) bool {
	_, ft, ok := in.t.cat.RecordField(ref.Object, field)
	if !ok || ft.Relation == "" {
		return false
	}
	for _, a := range ft.Attributes {
		if a.Storage == "reference" && !in.available(ref, field, field+a.Suffix) {
			return false
		}
	}
	return true
}

func (in *ruleInputs) links(ref records.Ref, field string) ([]records.Ref, error) {
	ep := endpoint{ref, field}
	if !in.linkAllowed(ref, field) {
		return nil, records.ErrForbidden
	}
	if in.page || in.batchLinks {
		return in.pageLinks(ep)
	}
	if members, ok := in.members[ep]; ok {
		return members, nil
	}
	if err := in.loadLinks([]records.Ref{ref}, field); err != nil {
		return nil, err
	}
	return in.members[ep], nil
}

// Load the same authorized hop for a set of anchors of one type. A member
// condition can inspect hundreds of tasks on different boards in one pass.
func (in *ruleInputs) loadLinks(anchors []records.Ref, field string) error {
	var ids []string
	var pending []records.Ref
	for _, ref := range anchors {
		if !in.linkAllowed(ref, field) {
			return records.ErrForbidden
		}
		if _, ok := in.members[endpoint{ref, field}]; ok {
			continue
		}
		pending = append(pending, ref)
		// A new node cannot inherit stored links from a colliding UUID.
		if in.draft != nil {
			if rec, tracked := in.draft.Lookup(ref); tracked && rec.IsDraft() {
				continue
			}
		}
		ids = append(ids, ref.ID)
	}
	stored := map[string][]records.Ref{}
	var err error
	if len(ids) > 0 {
		binding, ok := in.t.cat.RelationBinding(anchors[0].Object, field)
		if !ok {
			return records.ErrInvalid
		}
		stored, err = in.t.membersByAnchor(ids, binding)
		if err != nil {
			return err
		}
	}
	var targets []records.Ref
	for _, ref := range pending {
		refs := stored[ref.ID]
		if in.draft != nil {
			refs, err = in.draft.LinksFrom(ref, field, refs)
			if err != nil {
				return err
			}
		}
		if len(refs) > maxRuleLinks {
			return errRuleLinkLimit
		}
		targets = append(targets, refs...)
		stored[ref.ID] = refs
	}
	// Never accept an ACL-trimmed display list as a complete membership.
	if err := in.load(targets); err != nil {
		return err
	}
	for _, ref := range pending {
		in.members[endpoint{ref, field}] = stored[ref.ID]
	}
	return nil
}

// A type-qualified single link with a different concrete target is
// outside the predicate domain. An absent link is still an accessible null.
var errUnavailablePath = errors.New("relation target unavailable for this path")

func (in *ruleInputs) resolve(ref records.Ref, path expressions.Path) (any, error) {
	return in.resolveFiltered(ref, path, nil)
}

func (in *ruleInputs) resolveFiltered(ref records.Ref, path expressions.Path, filter *expressions.Predicate) (any, error) {
	for _, step := range path.Steps {
		refs, err := in.links(ref, step.Link.Field)
		if err != nil {
			return nil, err
		}
		if len(refs) == 0 {
			if strings.HasSuffix(path.Kind, "[]") {
				return []any{}, nil
			}
			return nil, nil
		}
		if len(refs) != 1 {
			return nil, records.ErrInvalid
		}
		if refs[0].Object != step.Target {
			return nil, errUnavailablePath
		}
		ref = refs[0]
	}
	a := path.Attribute
	if a.Storage == "reference" {
		refs, err := in.links(ref, a.Field)
		if err != nil {
			return nil, err
		}
		if a.Kind == "objectType" {
			for _, r := range refs {
				if !in.t.cat.ObjectUse(r.Object).Filterable {
					return nil, records.ErrForbidden
				}
			}
			return objectTypes(path.Kind, refs)
		}
		if path.Kind == "relation" {
			ids := make([]string, 0, len(refs))
			for _, r := range refs {
				if path.Target != "" && r.Object != path.Target {
					return nil, errUnavailablePath
				}
				ids = append(ids, r.ID)
			}
			return ids, nil
		}
		list := make([]any, 0, len(refs))
		position := 0
		for _, r := range refs {
			if path.Target != "" && r.Object != path.Target {
				continue
			}
			if filter != nil {
				match, err := in.match(r, records.Ref{}, filter)
				if err != nil {
					return nil, err
				}
				if !match {
					continue
				}
			}
			if path.Projection == nil {
				list = append(list, r.ID)
				continue
			}
			if path.Index != nil {
				if position == *path.Index {
					return in.resolve(r, *path.Projection)
				}
				position++
				continue
			}
			v, err := in.resolve(r, *path.Projection)
			if err == errUnavailablePath {
				// SQL filters this member before reducing the collection.
				// Counting it as a null would inflate COUNTBLANK.
				continue
			}
			if err != nil {
				return nil, err
			}
			list = append(list, v)
		}
		if path.Index != nil {
			return nil, nil
		}
		return list, nil
	}
	if !in.available(ref, a.Field, a.Key) {
		return nil, records.ErrForbidden
	}
	if in.draft != nil && in.t.cat.HasComputation(ref.Object, a.Field) {
		return in.computedAttribute(ref, a.Field, a.Key)
	}
	value, found := in.values[ref][a.Key]
	_, ft, _ := in.t.cat.RecordField(ref.Object, a.Field)
	if ft.Collection && len(ft.Attributes) > 1 {
		return projectedRole(in.values[ref][a.Field], a.Role)
	}
	if !found && a.Storage == "derived" {
		return nil, records.ErrForbidden
	}
	if strings.HasSuffix(path.Kind, "[]") && value == nil {
		return []any{}, nil
	}
	return value, nil
}

func (in *ruleInputs) match(ref, owner records.Ref, p *expressions.Predicate) (bool, error) {
	return in.matchInputs(ref, owner, p, nil)
}

// Only invalidWhen can use a conclusive violation when an operand is
// inaccessible. Never substitute a hidden value, including null, for it.
func (in *ruleInputs) matchInputs(ref, owner records.Ref, p *expressions.Predicate, private *bool) (bool, error) {
	result, err := in.evaluateInputs(ref, owner, p, private)
	return result == expressions.True, err
}

func (in *ruleInputs) evaluateInputs(ref, owner records.Ref, p *expressions.Predicate, private *bool) (expressions.Truth, error) {
	if p == nil {
		return expressions.True, nil
	}
	inputs := make(map[string]expressions.Value, len(p.Inputs)+len(p.Related))
	for _, key := range sortedKeys(p.Related) {
		match, err := in.relatedMatch(ref, p.Related[key])
		if err != nil {
			return expressions.Unknown, err
		}
		inputs[key] = expressions.Value{Kind: "boolean", Data: match}
	}
	for _, name := range slices.Sorted(maps.Keys(p.Inputs)) {
		path := p.Inputs[name]
		subject := ref
		if strings.HasPrefix(name, "$source.") {
			subject = owner
		}
		data, err := in.resolve(subject, path)
		if private != nil && errors.Is(err, records.ErrForbidden) {
			*private = true
			inputs[name] = expressions.Value{Kind: path.Kind, Inaccessible: true}
			continue
		}
		if err == errUnavailablePath {
			inputs[name] = expressions.Value{Kind: path.Kind, Inaccessible: true}
			continue
		}
		if err != nil {
			return expressions.Unknown, err
		}
		inputs[name] = expressions.Value{Kind: path.Kind, Data: data}
	}
	return in.t.environment().Evaluate(p.Tree, func(key string) (expressions.Value, error) {
		if key == metadata.PersistedOperand {
			create := in.writing != nil && in.writing.isNew(ref)
			if in.draft != nil {
				node, found := in.draft.Lookup(ref)
				create = found && node.IsDraft()
			}
			return expressions.Value{Kind: "boolean", Data: !create}, nil
		}
		data, ok := inputs[key]
		if !ok {
			return data, records.ErrInvalid
		}
		return data, nil
	})
}

// An ACL may hide another role in the tuple. Read the selected role from
// the authorized projection without requiring a writable, complete tuple.
func projectedRole(collection any, role string) ([]any, error) {
	if collection == nil {
		return []any{}, nil
	}
	items, ok := collection.([]any)
	if !ok {
		return nil, records.ErrInvalid
	}
	list := make([]any, 0, len(items))
	for _, item := range items {
		tuple, ok := item.(map[string]any)
		if !ok {
			return nil, records.ErrInvalid
		}
		value, ok := tuple[role]
		if !ok {
			return nil, records.ErrForbidden
		}
		list = append(list, value)
	}
	return list, nil
}
