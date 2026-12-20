package metadata

import (
	"reflect"
)

// OnlyObjectACLChanged includes a no-op. A digest covers both definitions
// and grants, so comparing digests alone cannot distinguish a schema update.
func (c *Catalog) OnlyObjectACLChanged(prior *Catalog, object string) bool {
	if c == nil || prior == nil || c.policies == nil || prior.policies == nil || len(c.initializedRoles) != 0 {
		return false
	}
	if _, ok := c.definitions.Objects[object]; !ok {
		return false
	}
	defs := c.definitions
	defs.ACLDigest = prior.definitions.ACLDigest
	if !reflect.DeepEqual(defs, prior.definitions) || !reflect.DeepEqual(c.resourcePolicies, prior.resourcePolicies) {
		return false
	}
	for key := range defs.Objects {
		if key != object && !reflect.DeepEqual(c.policies[key], prior.policies[key]) {
			return false
		}
	}
	return true
}

// HasSameACLOverrides checks whether a browser definition save preserves
// authorization. Only an explicit ACL publication may change existing grants.
// Newly authored objects inherit the prior publication's factory template.
func (c *Catalog) HasSameACLOverrides(prior *Catalog) bool {
	if c == nil || prior == nil || c.factoryPolicies == nil || prior.factoryPolicies == nil {
		return false // A schema-only receipt lacks the policies needed to authorize this change.
	}
	if c.definitions.RoleDefinitionsDigest != prior.definitions.RoleDefinitionsDigest || !reflect.DeepEqual(c.roleDefinitions, prior.roleDefinitions) || !reflect.DeepEqual(c.resourcePolicies, prior.resourcePolicies) || !reflect.DeepEqual(c.factoryACLDefaults, prior.factoryACLDefaults) {
		return false
	}
	for object, oldFactory := range prior.factoryPolicies {
		nextFactory, exists := c.factoryPolicies[object]
		if !exists || !reflect.DeepEqual(nextFactory, oldFactory) || !reflect.DeepEqual(c.policies[object], c.bindOwnership(object, prior.policies[object])) {
			return false
		}
	}
	for object, factory := range c.factoryPolicies {
		if _, existing := prior.factoryPolicies[object]; existing {
			continue
		}
		inherited := c.inheritedPolicy(object, prior.factoryACLDefaults)
		if !reflect.DeepEqual(factory, inherited) {
			return false
		}
		// The catalog omits empty effective policies. An empty inherited
		// policy still contains a canonical, non-nil grants slice.
		effective, exists := c.policies[object]
		if !exists {
			effective = ObjectACL{Grants: []RoleGrant{}}
		}
		if len(prior.roleDefinitions) > 0 {
			var err error
			inherited, err = c.newObjectPolicy(object, prior.roleDefinitions)
			if err != nil {
				return false
			}
		} else if len(c.roleKeys.byKey) > 1 {
			return false
		}
		if !reflect.DeepEqual(effective, CanonicalACL(c.bindOwnership(object, inherited))) {
			return false
		}
	}
	return true
}
