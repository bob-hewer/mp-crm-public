package metadata

import (
	"cmp"
	"maps"
	"slices"
)

// RecordACL selects grants for the few roles held by an authenticated actor.
// Canonical grants are grouped by role at publication. Reads copy no fields,
// grants or attributes belonging to another role or another object.
func (c *Catalog) RecordACL(object string, roles map[string]bool) (ObjectACL, bool) {
	if _, ok := c.definitions.Objects[object]; !ok {
		return ObjectACL{}, false
	}
	p := c.activeOwnership(object, c.policies[object])
	selected := ObjectACL{OwnerField: p.OwnerField, GroupField: p.GroupField}
	copyGrant := func(g RoleGrant) {
		g.Fields = slices.Clone(g.Fields)
		g.FieldAccess = maps.Clone(g.FieldAccess)
		g.AttributeAccess = maps.Clone(g.AttributeAccess)
		selected.Grants = append(selected.Grants, g)
	}
	if len(roles) >= len(p.Grants) {
		for _, g := range p.Grants {
			if roles[g.RoleID] {
				copyGrant(g)
			}
		}
	} else {
		for _, role := range slices.Sorted(maps.Keys(roles)) {
			if !roles[role] {
				continue
			}
			start, found := slices.BinarySearchFunc(p.Grants, role, func(g RoleGrant, id string) int { return cmp.Compare(g.RoleID, id) })
			if !found {
				continue
			}
			for _, g := range p.Grants[start:] {
				if g.RoleID != role {
					break
				}
				copyGrant(g)
			}
		}
	}
	return selected, true
}
