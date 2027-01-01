package metadata

import (
	"encoding/json"
	"errors"
	"iter"
	"maps"
	"reflect"
	"slices"
	"strings"
)

// GeneralRoleID is the stable identity shared by factory ACLs and the seeded
// Role record. A display-name change never changes which role a grant applies to.
const GeneralRoleID = "00000000-0000-4000-8000-000000000002"

// ObjectACLDirectory holds both factory and instance policies for CRM objects.
const ObjectACLDirectory = "acl/objects"
const defaultACLPath = ObjectACLDirectory + "/_defaults.json"

func ObjectACLPath(key string) string { return ObjectACLDirectory + "/" + key + ".json" }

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
	return mergeDeletionGrants(CanonicalACL(previous))
}

// Adapt a startup or migration recipe to the scope bindings available on an object.
func (c *Catalog) inheritedPolicy(key string, template ObjectACL) ObjectACL {
	// A factory object may hide its creator. Drop only the template's own
	// grants there. A locally authored scope must still name a usable field.
	if template.OwnerField != "" && !c.ValidScopeField(key, template.OwnerField, "User") {
		template.OwnerField = ""
		template.Grants = slices.DeleteFunc(slices.Clone(template.Grants), func(g RoleGrant) bool { return g.Scope == "own" })
	}
	return template
}

func (c *Catalog) factoryPolicy(key string, object document, absolute bool) (ObjectACL, error) {
	common := c.inheritedPolicy(key, c.factoryACLDefaults)
	base, err := encodeACL(common)
	if err != nil {
		return ObjectACL{}, err
	}
	if err = validateACLDelta(object); err != nil {
		return ObjectACL{}, err
	}
	if absolute {
		base = document{}
	}
	mergeACLDocument(base, object)
	return decodeACL(base)
}

// InitialObjectPolicies creates a durable role entry for each instance object
// whose definition is present in this candidate but whose ACL file is absent.
func (c *Catalog) InitialObjectPolicies() (map[string]json.RawMessage, error) {
	out := make(map[string]json.RawMessage, len(c.missingObjectPolicies))
	for _, key := range c.missingObjectPolicies {
		p, _ := c.ObjectACL(key)
		raw, err := c.ACLOverride(key, p)
		if err != nil {
			return nil, err
		}
		out[key] = raw
	}
	return out, nil
}

// A format-1 general block was a delta including tombstones. Only an explicit
// format-2 document may replace that role wholesale, including denying all.
func (r roleKeyIndex) flattenObjectPolicy(source document) (document, bool, error) {
	_, absolute := source["FormatVersion"]
	if absolute {
		source = maps.Clone(source)
		delete(source, "FormatVersion")
		_, ok := source[GeneralRoleKey].(document)
		if !ok {
			return nil, true, AtSourcePath("/general", errors.New("expected a complete general role"))
		}
		for name, body := range source {
			if name == "grants" || objectACLFile.header(name) {
				return nil, true, AtSourcePath("/"+escapePointer(name), errors.New("expected role-grouped object ACL"))
			}
			if role, ok := body.(document); ok && !strings.HasPrefix(name, "$") {
				if err := rejectRemoval(role, "/"+escapePointer(name)); err != nil {
					return nil, true, err
				}
			}
		}
	}
	doc, err := r.flattenACL(source, objectACLFile)
	return doc, absolute, err
}

func rejectRemoval(d document, path string) error {
	for k, v := range d {
		if v == nil {
			return AtSourcePath(path+"/"+escapePointer(k), errors.New("a complete role cannot contain a removal marker"))
		}
		if child, ok := v.(document); ok {
			if err := rejectRemoval(child, path+"/"+escapePointer(k)); err != nil {
				return err
			}
		}
	}
	return nil
}

func removeRoleGrants(doc document, ids map[string]bool) {
	grants, _ := doc["grants"].(document)
	for key := range grants {
		id, _, _ := strings.Cut(key, "/")
		if ids[id] {
			delete(grants, key)
		}
	}
}

// Both role keys and legacy UUID/action grants may name a locally configured
// role. Its presence survives when the administrator revokes its last grant.
func (r roleKeyIndex) authoredObjectRoles(source, flat document) map[string]bool {
	ids := map[string]bool{}
	for k := range source {
		if id := r.byKey[k]; id != "" {
			ids[id] = true
		}
	}
	grants, _ := flat["grants"].(document)
	for k := range grants {
		id, _, _ := strings.Cut(k, "/")
		ids[id] = true
	}
	return ids
}

// WithRoleDefinitions binds the catalog to the specific materialized role
// settings loaded alongside it; record reads consult the prepared object ACL.
func (c *Catalog) WithRoleDefinitions(defs map[string]RoleTemplate) *Catalog {
	next := *c
	next.roleDefinitions = maps.Clone(defs)
	for name, def := range next.roleDefinitions {
		next.roleDefinitions[name] = def.clone()
	}
	return &next
}

func (c *Catalog) definitionPolicy(key string, def RoleTemplate) (ObjectACL, error) {
	doc, err := c.roleKeys.flattenACL(def.ObjectPolicy(key), objectACLFile)
	if err != nil {
		return ObjectACL{}, err
	}
	return decodeACL(doc)
}

// WithFactoryGeneral replaces only General's grants, including legacy field
// exceptions. Ownership bindings and all custom roles belong to the object.
// The raw loader keeps historic policies intact for migration and verification.
func (c *Catalog) WithFactoryGeneral(p ObjectACL) ObjectACL {
	if !slices.Contains(c.ProtectedRoleIDs(), GeneralRoleID) {
		return p
	}
	return c.initialGeneral(p)
}

func (c *Catalog) initialGeneral(p ObjectACL) ObjectACL {
	p.Grants = slices.DeleteFunc(slices.Clone(p.Grants), func(g RoleGrant) bool { return g.RoleID == GeneralRoleID })
	for _, g := range c.factoryACLDefaults.Grants {
		if g.RoleID == GeneralRoleID {
			p.Grants = append(p.Grants, g)
		}
	}
	return CanonicalACL(p)
}

// HasFactoryGeneral detects stale accepted policies even if the installation
// already records the latest factory baseline in the role definition.
func (c *Catalog) HasFactoryGeneral() bool {
	if !slices.Contains(c.ProtectedRoleIDs(), GeneralRoleID) {
		return true
	}
	want := c.WithFactoryGeneral(ObjectACL{}).Grants
	roles := map[string]bool{GeneralRoleID: true}
	for object := range c.definitions.Objects {
		p, _ := c.RecordACL(object, roles)
		if !c.customObjectRoles[object][GeneralRoleID] || !reflect.DeepEqual(CanonicalACL(p).Grants, want) {
			return false
		}
	}
	return true
}

// New objects keep factory ownership bindings. Historical custom role
// templates must never open an object that did not exist at publication.
func (c *Catalog) newObjectPolicy(object string, defs map[string]RoleTemplate) (ObjectACL, error) {
	if _, exists := c.definitions.Objects[object]; !exists || len(defs) != len(c.roleKeys.byKey) {
		return ObjectACL{}, ErrInvalidChange
	}
	factory := c.factoryPolicies[object]
	result := ObjectACL{OwnerField: factory.OwnerField, GroupField: factory.GroupField}
	for key := range c.roleKeys.byKey {
		if _, ok := defs[key]; !ok {
			return ObjectACL{}, ErrInvalidChange
		}
	}
	return c.initialGeneral(result), nil
}

func (c *Catalog) NewObjectPolicy(object string, defs map[string]RoleTemplate) (json.RawMessage, error) {
	p, err := c.newObjectPolicy(object, defs)
	if err != nil {
		return nil, err
	}
	ids := slices.Collect(maps.Values(c.roleKeys.byKey))
	return c.aclOverride(object, p, c.roleKeys, ids...)
}

// ObjectPolicyWithNewRoles materializes General and an explicit empty entry
// for each missing custom role. Existing grants and revocations survive retries.
func (c *Catalog) ObjectPolicyWithNewRoles(object string, keys iter.Seq[string]) (json.RawMessage, error) {
	p, ok := c.ObjectACL(object)
	if !ok {
		return nil, ErrInvalidChange
	}
	present := maps.Clone(c.factoryObjectRoles[object])
	maps.Copy(present, c.customObjectRoles[object])
	added := []string{GeneralRoleID}
	for key := range keys {
		id := c.roleKeys.byKey[key]
		if id == "" {
			return nil, ErrInvalidChange
		}
		if present[id] || id == GeneralRoleID {
			continue
		}
		added = append(added, id)
	}
	return c.aclOverride(object, c.WithFactoryGeneral(p), c.roleKeys, added...)
}

// CopyRolePolicies includes archived objects and stored scopes, which may
// be hidden in the editor while a group or assignee field is disabled.
func (c *Catalog) CopyRolePolicies(roles RoleKeys, source, target string) (map[string]json.RawMessage, error) {
	idx, err := indexRoleKeys(roles)
	if err != nil {
		return nil, err
	}
	from, to := c.roleKeys.byKey[source], idx.byKey[target]
	if from == "" || idx.byKey[source] != from || to == "" || c.roleKeys.byKey[target] != "" {
		return nil, ErrInvalidChange
	}
	result := map[string]json.RawMessage{}
	for object := range c.definitions.Objects {
		policy, _ := c.ObjectACL(object)
		for _, grant := range policy.Grants {
			if grant.RoleID == from {
				grant.RoleID = to
				policy.Grants = append(policy.Grants, grant)
			}
		}
		result[object], err = c.aclOverride(object, policy, idx, to)
		if err != nil {
			return nil, err
		}
	}
	return result, nil
}

// MigrateObjectRole updates inherited operations of one role. Each operation's
// complete scopes and field/attribute exceptions form the comparison unit.
// Other roles and administrator-specific overrides stay untouched.
func (c *Catalog) MigrateObjectRole(object, key string, old, next RoleTemplate) (json.RawMessage, error) {
	current, ok := c.ObjectACL(object)
	id := c.roleKeys.byKey[key]
	if !ok || id == "" || id == GeneralRoleID {
		return nil, ErrInvalidChange
	}
	before, err := c.definitionPolicy(key, old)
	if err != nil {
		return nil, err
	}
	after, err := c.definitionPolicy(key, next)
	if err != nil {
		return nil, err
	}
	// Preserve the distinction between absent field exceptions and an explicitly
	// empty permitted field list through CanonicalACL, as in the authorization receipt.
	byAction := func(p ObjectACL) map[string][]RoleGrant {
		out := map[string][]RoleGrant{}
		for _, g := range CanonicalACL(p).Grants {
			if g.RoleID == id {
				out[g.Action] = append(out[g.Action], g)
			}
		}
		return out
	}
	prior, desired, actual := byAction(before), byAction(after), byAction(current)
	for _, action := range objectActions {
		if reflect.DeepEqual(prior[action], desired[action]) || !reflect.DeepEqual(actual[action], prior[action]) {
			continue
		}
		current.Grants = slices.DeleteFunc(current.Grants, func(g RoleGrant) bool { return g.RoleID == id && g.Action == action })
		current.Grants = append(current.Grants, desired[action]...)
	}
	return c.aclOverride(object, current, c.roleKeys, id)
}
