package metadata

import (
	"fmt"
	"slices"
	"strings"
)

// Candidates come from the published object's own relation endpoints. Both
// ends of a many-to-many edge are usable, each in its declared direction.
func (c *Catalog) groupScopeFields(object string) []string {
	var fields []string
	for field := range c.definitions.Objects[object].Relations {
		if c.ValidScopeField(object, field, "Group") {
			fields = append(fields, field)
		}
	}
	slices.Sort(fields)
	return fields
}

// Older sources can have group grants without a stored binding. Preserve
// the accepted field before attempting legacy single-relation resolution.
// New manager policies pass through PreserveOwnership first.
func (c *Catalog) resolveGroupField(object string, p ObjectACL, previous string) (ObjectACL, error) {
	p = c.bindOwnership(object, p)
	if p.GroupField != "" || !slices.ContainsFunc(p.Grants, func(g RoleGrant) bool { return g.requiredScopes()&ScopeGroup != 0 }) {
		return p, nil
	}
	if previous != "" {
		p.GroupField = previous
		return p, nil
	}
	fields := c.groupScopeFields(object)
	switch len(fields) {
	case 0:
		return ObjectACL{}, fmt.Errorf("%s has no usable relation to Group for group scope", object)
	case 1:
		p.GroupField = fields[0]
		return p, nil
	default:
		return ObjectACL{}, fmt.Errorf("select groupField for %s among its relations to Group: %s", object, strings.Join(fields, ", "))
	}
}

// PreserveOwnership keeps ACL edits separate from changing object settings.
// Existing group grants and exceptions survive a disabled switch, but no
// additional grant may choose that scope until the binding is active again.
func (c *Catalog) PreserveOwnership(object string, p *ObjectACL) error {
	prior := c.policies[object]
	if p.OwnerField != "" && p.OwnerField != prior.OwnerField || p.GroupField != "" && p.GroupField != prior.GroupField {
		return ErrInvalidChange
	}
	p.OwnerField, p.GroupField = prior.OwnerField, prior.GroupField
	if c.activeOwnership(object, prior).GroupField != "" {
		return nil
	}
	for _, g := range p.Grants {
		if g.requiredScopes()&ScopeGroup == 0 {
			continue
		}
		i, found := slices.BinarySearchFunc(prior.Grants, grantKey(g), func(g RoleGrant, k string) int { return strings.Compare(grantKey(g), k) })
		if !found || addsGroupException(prior.Grants[i].FieldAccess, g.FieldAccess) || addsGroupException(prior.Grants[i].AttributeAccess, g.AttributeAccess) {
			return ErrInvalidChange
		}
	}
	return nil
}

func addsGroupException(before, after map[string]AccessLevel) bool {
	for key, level := range after {
		if level == AccessGroup && before[key] != AccessGroup {
			return true
		}
	}
	return false
}
