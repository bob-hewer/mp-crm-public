package records

import (
	"slices"

	"mpcrm/internal/core/metadata"
)

func (g *Graph) relation(ref Ref, key string) (*Record, metadata.FieldType, error) {
	r, ok := g.Lookup(ref)
	if !ok {
		return nil, metadata.FieldType{}, ErrNotFound
	}
	_, ft, ok := g.catalog.RecordField(ref.Object, key)
	if !ok || ft.Relation == "" {
		return nil, metadata.FieldType{}, ErrInvalid
	}
	return r, ft, nil
}

// SetLinks declares the desired endpoint membership. Callers may link draft
// identities before either endpoint is complete or persistent.
func (g *Graph) SetLinks(ref Ref, key string, targets ...Ref) error {
	r, ft, err := g.relation(ref, key)
	if err != nil {
		return err
	}
	allowed := g.catalog.RelationTargets(ref.Object, key)
	seen := map[Ref]bool{}
	for _, dst := range targets {
		if !ValidID(dst.ID) || !slices.Contains(allowed, dst.Object) || seen[dst] {
			return ErrInvalid
		}
		seen[dst] = true
	}
	wire, err := linkValues(key, ft, targets)
	if err != nil {
		return err
	}
	if err := r.Assign(wire); err != nil {
		return err
	}
	binding, _ := g.catalog.RelationBinding(ref.Object, key)
	g.edits = slices.DeleteFunc(g.edits, func(e MembershipEdit) bool {
		if e.Anchor == ref && e.Field == key {
			return true
		}
		// A later replacement supersedes incompatible member
		// edits made from the opposite endpoint.
		return e.Target == ref && e.Field == binding.InverseFor(e.Anchor.Object) &&
			e.Add != seen[e.Anchor]
	})
	return nil
}
func linkValues(key string, ft metadata.FieldType, targets []Ref) (map[string]any, error) {
	if ft.Relation == "many" || ft.Relation == "parents" {
		items := make([]any, len(targets))
		for i, dst := range targets {
			m := map[string]any{"id": dst.ID}
			if ft.Relation == "parents" {
				m["parentType"] = dst.Object
			}
			items[i] = m
		}
		return map[string]any{key: items}, nil
	}
	if len(targets) > 1 {
		return nil, ErrInvalid
	}
	values := map[string]any{}
	for _, a := range ft.Attributes {
		switch a.Role {
		case "id", "type":
			var v any
			if len(targets) == 1 {
				if a.Role == "type" {
					v = targets[0].Object
				} else {
					v = targets[0].ID
				}
			}
			values[key+a.Suffix] = v
		}
	}
	return values, nil
}

func (g *Graph) directLinks(r *Record, key string, ft metadata.FieldType, stored []Ref, useStored bool) ([]Ref, bool, error) {
	set := false
	for _, k := range inputKeys(key, ft) {
		set = set || r.IsAssigned(k)
	}
	if !set && useStored {
		return slices.Clone(stored), false, nil
	}
	data := r.effectiveField(key, ft)
	if !set {
		value, known, err := ReadFieldValue(g.catalog, r.ref.Object, key, data)
		if !known || err != nil {
			return nil, false, err
		}
		return value.References(), false, nil
	}
	refs, err := decodeRelation(key, ft, g.catalog.RelationTargets(r.ref.Object, key), data)
	return refs, true, err
}

// AssignedLinks reads the explicit relation input without applying inverse
// edits or deriving a value from the record's baseline.
func (g *Graph) AssignedLinks(ref Ref, key string) ([]Ref, bool, error) {
	r, ft, err := g.relation(ref, key)
	if err != nil {
		return nil, false, err
	}
	return g.directLinks(r, key, ft, nil, true)
}

// Links projects the desired membership including changes declared from the
// opposite side by other records in the graph. Contradictory explicit endpoint
// replacements are rejected. Unloaded records remain references.
func (g *Graph) Links(ref Ref, key string) ([]Ref, error) {
	return g.links(ref, key, nil, false)
}

// LinksFrom applies the graph's direct and inverse edits to a storage-supplied
// baseline. Authorization of an owner or group uses this method because an
// editable projection may omit membership or carry untrusted original values.
func (g *Graph) LinksFrom(ref Ref, key string, stored []Ref) ([]Ref, error) {
	return g.links(ref, key, stored, true)
}

func (g *Graph) links(ref Ref, key string, stored []Ref, useStored bool) ([]Ref, error) {
	r, ft, err := g.relation(ref, key)
	if err == ErrNotFound && useStored {
		// A tracked inverse endpoint can edit an existing member by reference
		// without submitting any of that member's own fields.
		_, t, ok := g.catalog.RecordField(ref.Object, key)
		if !ok || t.Relation == "" {
			return nil, ErrInvalid
		}
		r, ft, err = &Record{catalog: g.catalog, ref: ref}, t, nil
	}
	if err != nil {
		return nil, err
	}
	targets, explicit, err := g.directLinks(r, key, ft, stored, useStored)
	if err != nil {
		return nil, err
	}
	b, ok := g.catalog.RelationBinding(ref.Object, key)
	if !ok {
		return nil, ErrInvalid
	}
	for _, other := range g.order {
		otherObject := other.ref.Object
		otherKey := b.InverseFor(otherObject)
		if otherKey == "" {
			continue
		}
		_, otherType, ok := g.catalog.RecordField(otherObject, otherKey)
		if !ok {
			return nil, ErrInvalid
		}
		if !slices.ContainsFunc(inputKeys(otherKey, otherType), other.IsAssigned) {
			continue
		}
		members, changed, err := g.directLinks(other, otherKey, otherType, nil, false)
		if err != nil {
			return nil, err
		}
		if !changed {
			continue
		}
		want, has := slices.Contains(members, ref), slices.Contains(targets, other.ref)
		if want == has {
			continue
		}
		if explicit {
			return nil, ErrInvalid
		}
		if want {
			targets = append(targets, other.ref)
		} else {
			targets = slices.DeleteFunc(targets, func(t Ref) bool { return t == other.ref })
		}
	}
	for _, edit := range g.edits {
		var target Ref
		switch {
		case edit.Anchor == ref && edit.Field == key:
			target = edit.Target
		case edit.Target == ref && edit.Field == b.InverseFor(edit.Anchor.Object):
			target = edit.Anchor
		default:
			continue
		}
		targets = editMember(targets, ft, target, edit.Add)
	}
	if (ft.Relation == "one" || ft.Relation == "parent") && len(targets) > 1 {
		return nil, ErrInvalid
	}
	return targets, nil
}

func sameMembers(a, b []Ref) bool {
	if len(a) != len(b) {
		return false
	}
	set := make(map[Ref]bool, len(a))
	for _, v := range a {
		set[v] = true
	}
	for _, v := range b {
		if !set[v] {
			return false
		}
	}
	return true
}

// MembershipEdit changes a single member without replacing the other members.
// This matters for large endpoints and relations containing hidden records.
type MembershipEdit struct {
	Anchor Ref
	Field  string
	Target Ref
	Add    bool
}

func (g *Graph) MembershipEdits() []MembershipEdit { return slices.Clone(g.edits) }
func (g *Graph) EditMembership(anchor Ref, key string, target Ref, add bool) error {
	node, ft, err := g.relation(anchor, key)
	if err != nil {
		return err
	}
	if !ValidID(target.ID) || !slices.Contains(g.catalog.RelationTargets(anchor.Object, key), target.Object) {
		return ErrInvalid
	}
	replace := add && !multiple(ft)
	binding, _ := g.catalog.RelationBinding(anchor.Object, key)
	inverse, err := g.assignedInverseEdits(binding, anchor, target, add, replace)
	if err != nil {
		return err
	}
	switch {
	case replace:
		// Adding to a singular endpoint replaces even a hidden previous value.
		if err := g.SetLinks(anchor, key, target); err != nil {
			return err
		}
	case node.IsDraft() || slices.ContainsFunc(inputKeys(key, ft), node.IsAssigned):
		current, err := g.Links(anchor, key)
		if err != nil {
			return err
		}
		if err := g.SetLinks(anchor, key, editMember(current, ft, target, add)...); err != nil {
			return err
		}
	default:
		g.setMembershipEdit(MembershipEdit{anchor, key, target, add}, binding.InverseFor(target.Object))
	}
	for _, change := range inverse {
		if err := g.SetLinks(change.ref, binding.InverseFor(change.ref.Object), change.members...); err != nil {
			return err
		}
	}
	return nil
}

func editMember(members []Ref, ft metadata.FieldType, target Ref, add bool) []Ref {
	if !add {
		return slices.DeleteFunc(members, func(v Ref) bool { return v == target })
	}
	if !multiple(ft) {
		return []Ref{target}
	}
	if slices.Contains(members, target) {
		return members
	}
	return append(members, target)
}

func (g *Graph) setMembershipEdit(edit MembershipEdit, inverseField string) {
	g.edits = slices.DeleteFunc(g.edits, func(e MembershipEdit) bool {
		if e.Anchor == edit.Anchor && e.Field == edit.Field && e.Target == edit.Target {
			return true
		}
		// Keep compatible submissions from both sides for authorization.
		return e.Anchor == edit.Target && e.Field == inverseField && e.Target == edit.Anchor && e.Add != edit.Add
	})
	g.edits = append(g.edits, edit)
}

type inverseAssignment struct {
	ref     Ref
	members []Ref
}

// Fold a member edit into explicit opposite replacements before changing either
// endpoint. Never turn a partial projection of stored members into a replacement.
// Keep the original edit for authorization on its own endpoint.
func (g *Graph) assignedInverseEdits(b metadata.RelationBinding, anchor, target Ref, add, replace bool) ([]inverseAssignment, error) {
	var changes []inverseAssignment
	for _, other := range g.order {
		// Replacing a singular link also releases the anchor from any
		// explicitly assigned collection of a previous parent.
		key := b.InverseFor(other.ref.Object)
		if key == "" || (other.ref != target && !replace) {
			continue
		}
		_, ft, ok := g.catalog.RecordField(other.ref.Object, key)
		if !ok {
			return nil, ErrInvalid
		}
		members, assigned, err := g.directLinks(other, key, ft, nil, true)
		if err != nil {
			return nil, err
		}
		want := add && other.ref == target
		if assigned && slices.Contains(members, anchor) != want {
			changes = append(changes, inverseAssignment{other.ref, editMember(members, ft, anchor, want)})
		}
	}
	return changes, nil
}

// UserMembershipOwner names the physical object whose users collection is
// edited by the administrative User card.
func UserMembershipOwner(field string) string {
	switch field {
	case "roles":
		return "Role"
	case "groups":
		return "Group"
	}
	return ""
}
