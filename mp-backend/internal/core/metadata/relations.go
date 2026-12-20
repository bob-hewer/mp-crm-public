package metadata

import (
	"fmt"
	"maps"
	"slices"
)

// RelationBinding identifies the physical endpoint backing a field. InverseField
// names the opposite field when one was declared. TargetObject is populated only
// for a fixed-type endpoint.
type RelationBinding struct {
	OwnerObject, OwnerField, OwnerCardinality string
	InverseField, TargetObject                string
	Reversed                                  bool
	// Keep bindings comparable for batching storage operations. The index
	// belongs to the immutable catalog and is never exposed to callers.
	inverses *map[string]string
}

// InverseFor resolves the opposite field for a concrete record type.
// Different targets can have different available keys for the same relation.
func (b RelationBinding) InverseFor(target string) string {
	if b.inverses != nil {
		return (*b.inverses)[target]
	}
	if target == b.TargetObject {
		return b.InverseField
	}
	return ""
}

func (c *Catalog) RelationBinding(object, field string) (RelationBinding, bool) {
	b, ok := c.bindings[relationKey{object, field}]
	return b, ok
}

// The declared owner never moves merely because the opposite endpoint is added.
// A child FK can be read in reverse, as can the endpoints of a many-to-many edge.
func compileRelationBindings(d Definitions, isUnique func(string, string) bool) (map[relationKey]RelationBinding, error) {
	bindings := map[relationKey]RelationBinding{}
	objects := slices.Sorted(maps.Keys(d.Objects))
	for _, name := range objects {
		o := d.Objects[name]
		for field, r := range o.Relations {
			if r.CascadeDelete && (name == "User" || name == "Role" || name == "Group" || isAuditField(field) || string(o.Fields[field].Settings["systemManaged"]) == "true") {
				return nil, AtObjectSource(name, invalidRelation(field, "/cascadeDelete", "invalid_relation", fmt.Errorf("cannot cascade system relation %s.%s", name, field)))
			}
			cardinality := d.FieldTypes[o.Fields[field].Type].Relation
			binding := RelationBinding{OwnerObject: name, OwnerField: field, OwnerCardinality: cardinality}
			if cardinality == "one" || cardinality == "many" {
				binding.TargetObject = r.Targets[0]
			}
			bindings[relationKey{name, field}] = binding
		}
	}
	for _, name := range objects {
		o := d.Objects[name]
		for _, field := range slices.Sorted(maps.Keys(o.Relations)) {
			r := o.Relations[field]
			if r.InverseOf == "" {
				continue
			}
			local := relationKey{name, field}
			reverse := bindings[local]
			physical := relationKey{reverse.TargetObject, r.InverseOf}
			owner, found := bindings[physical]
			// These are projections of the same identity and name. Extra stored roles
			// cannot be resolved through another field's storage.
			// A singular inverse has no FK of its own. Only a UNIQUE
			// constraint on the owning FK can guarantee one visible member.
			inverseOK := reverse.OwnerCardinality == "many" || reverse.OwnerCardinality == "one" &&
				owner.OwnerCardinality == "one" && isUnique(physical.object, physical.field) &&
				!isUnique(name, field)
			link := d.Objects[physical.object].Relations[physical.field]
			poly := owner.OwnerCardinality == "parent" || owner.OwnerCardinality == "parents"
			expected := 2
			if poly {
				expected = 3
			}
			if !inverseOK || local == physical || !found || isAuditField(r.InverseOf) ||
				!slices.Contains(link.Targets, name) || link.InverseOf != "" ||
				len(d.FieldTypes[o.Fields[field].Type].Attributes) != 2 || len(d.FieldTypes[d.Objects[physical.object].Fields[physical.field].Type].Attributes) != expected ||
				owner.InverseFor(name) != "" {
				err := fmt.Errorf("invalid inverseOf on %s.%s: expected one unpaired endpoint on the target pointing back to %s", name, field, name)
				return nil, AtObjectSource(name, invalidRelation(field, "/inverseOf", "invalid_inverse", err))
			}
			if poly {
				if owner.inverses == nil {
					owner.inverses = &map[string]string{}
				}
				(*owner.inverses)[name] = field
			} else {
				owner.InverseField = field
			}
			bindings[physical] = owner
			bindings[local] = RelationBinding{OwnerObject: physical.object, OwnerField: physical.field, OwnerCardinality: owner.OwnerCardinality, TargetObject: reverse.TargetObject, InverseField: physical.field, Reversed: true}
		}
	}
	return bindings, nil
}
