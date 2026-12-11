package metadata

import "slices"

// GeneralRoleID is the stable identity shared by factory ACLs and the seeded
// Role record. A display-name change never changes which role a grant applies to.
const GeneralRoleID = "00000000-0000-4000-8000-000000000002"

const defaultACLPath = "acl/_defaults.json"

// A legacy installation has no General role. Keep its explicit rules and add
// the General entry from the policy for the new installation.
func NormalizeLegacyACL(previous, current ObjectACL) ObjectACL {
	previous = CanonicalACL(previous)
	// In the old API a grant to create or update also allowed the relations
	// editable by that operation. Keep that capability under the same row
	// scope. CRUD field checks still run for each submitted change.
	type identity struct{ role, action, scope string }
	present := map[identity]bool{}
	for _, g := range previous.Grants {
		present[identity{g.RoleID, g.Action, g.Scope}] = true
	}
	for _, g := range previous.Grants {
		if g.Action != "create" && g.Action != "update" {
			continue
		}
		for _, action := range []string{"relate", "assign"} {
			key := identity{g.RoleID, action, g.Scope}
			if !present[key] {
				present[key] = true
				previous.Grants = append(previous.Grants, RoleGrant{RoleID: g.RoleID, Action: action, Scope: g.Scope})
			}
		}
	}
	if previous.OwnerField == "" {
		previous.OwnerField = current.OwnerField
	}
	for _, grant := range current.Grants {
		if grant.RoleID == GeneralRoleID {
			previous.Grants = append(previous.Grants, grant)
		}
	}
	return CanonicalACL(previous)
}

// Factory defaults apply to future objects too. Individual factory documents
// refine those defaults with the same grant keys used in instance overrides.
func (c *Catalog) factoryPolicy(key string, defaults, object document) (ObjectACL, error) {
	common, err := decodeACL(defaults)
	if err != nil {
		return ObjectACL{}, err
	}
	// A factory object may hide its creator. Drop only the template's own
	// grants there. A locally authored scope must still name a usable field.
	if common.OwnerField != "" && !c.ValidScopeField(key, common.OwnerField, "User") {
		common.OwnerField = ""
		common.Grants = slices.DeleteFunc(common.Grants, func(g RoleGrant) bool { return g.Scope == "own" })
	}
	base, err := encodeACL(common)
	if err != nil {
		return ObjectACL{}, err
	}
	if err = validateACLDelta(object); err != nil {
		return ObjectACL{}, err
	}
	mergeACLDocument(base, object)
	return decodeACL(base)
}
