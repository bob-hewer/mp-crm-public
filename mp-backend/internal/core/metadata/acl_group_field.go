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

// Resolve a group binding only for grants that actually use one. Browser
// saves retain a previously selected relation unless the caller chooses a
// different one. A stale selection must fail validation instead of silently
// transferring the grant to an unrelated group.
func (c *Catalog) resolveGroupField(object string, p ObjectACL, previous string) (ObjectACL, error) {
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
