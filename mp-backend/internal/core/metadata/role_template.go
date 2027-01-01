package metadata

import (
	"fmt"
	"io/fs"
	"maps"
	"slices"

	"mpcrm/internal/core/records/identity"
)

const RoleDefinitionDirectory = "acl/roles"
const GeneralRoleTemplatePath = RoleDefinitionDirectory + "/general.json"
const RoleFactoryBaseKey = "$factoryBase"

func RoleDefinitionPath(key string) string { return RoleDefinitionDirectory + "/" + key + ".json" }

// RoleTemplate describes the initial object, administration and file permissions
// stored for a role or supplied by the factory.
type RoleTemplate struct {
	// An exception can remove a resource from this role's booking grants.
	// It grants nothing itself, even if all booking grants are later removed.
	DeniedBookingResources []string `json:"deniedBookingResources,omitempty"`
	Objects                struct {
		OwnerField string            `json:"ownerField"`
		Actions    map[string]string `json:"actions"`
	} `json:"objects"`
	Settings map[string]SectionAccess   `json:"settings,omitempty"`
	Admin    map[string]map[string]bool `json:"admin"`
	Files    map[string]map[string]bool `json:"files"`
}

func ReadGeneralRoleTemplate(root fs.FS) (RoleTemplate, error) {
	raw, err := fs.ReadFile(root, GeneralRoleTemplatePath)
	if err != nil {
		return RoleTemplate{}, err
	}
	return DecodeRoleDefinition(GeneralRoleKey, raw)
}

// DecodeRoleDefinition validates one complete, self-contained role document.
func DecodeRoleDefinition(key string, raw []byte) (RoleTemplate, error) {
	if !ValidRoleKey(key) {
		return RoleTemplate{}, fmt.Errorf("invalid role definition key %q", key)
	}
	file := RoleDefinitionPath(key)
	doc, err := parseFileDocument(file, raw)
	if err != nil {
		return RoleTemplate{}, &SourceFileError{File: file, Err: err}
	}
	if rawBase, exists := doc[RoleFactoryBaseKey]; exists {
		base, ok := rawBase.(document)
		if !ok || key != GeneralRoleKey {
			return RoleTemplate{}, &SourceFileError{File: file, Err: AtSourcePath("/"+RoleFactoryBaseKey, fmt.Errorf("factory baseline is supported only as an object on General"))}
		}
		if _, err := decodeRoleTemplate(base); err != nil {
			// A previous baseline is one provenance value, separate from active grants.
			return RoleTemplate{}, &SourceFileError{File: file, Err: AtSourcePath("/"+RoleFactoryBaseKey, err)}
		}
		delete(doc, RoleFactoryBaseKey)
	}
	t, err := decodeRoleTemplate(doc)
	if err != nil {
		return RoleTemplate{}, &SourceFileError{File: file, Err: err}
	}
	return t, nil
}

func decodeRoleTemplate(doc document) (RoleTemplate, error) {
	var t RoleTemplate
	if err := validateSettings(doc); err != nil {
		return t, AtSourcePath("/settings", err)
	}
	if err := decodeSource(doc, &t); err != nil {
		return t, err
	}
	seen := map[string]bool{}
	for _, id := range t.DeniedBookingResources {
		if !identity.Valid(id) || seen[id] {
			return t, AtSourcePath("/deniedBookingResources", fmt.Errorf("invalid or duplicate resource ID"))
		}
		seen[id] = true
	}
	if _, ok := doc["objects"]; !ok {
		return t, AtSourcePath("/objects", fmt.Errorf("missing role object settings"))
	}
	if !validIdentifier(t.Objects.OwnerField, fieldName) {
		return t, AtSourcePath("/objects/ownerField", fmt.Errorf("invalid owner field"))
	}
	if t.Objects.Actions == nil {
		return t, AtSourcePath("/objects/actions", fmt.Errorf("missing object actions"))
	}
	if t.Admin == nil {
		return t, AtSourcePath("/admin", fmt.Errorf("missing administration settings"))
	}
	if t.Files == nil {
		return t, AtSourcePath("/files", fmt.Errorf("missing storage settings"))
	}
	// Earlier role files, including General's saved factory baseline, predate
	// this permission. Never infer it from existing read or write grants.
	if _, ok := t.Objects.Actions[ProtectedFieldsAction]; !ok {
		t.Objects.Actions[ProtectedFieldsAction] = "none"
	}
	for _, a := range objectActions {
		if _, ok := t.Objects.Actions[a]; !ok {
			return t, AtSourcePath("/objects/actions/"+escapePointer(a), fmt.Errorf("missing object action"))
		}
	}
	for a, scope := range t.Objects.Actions {
		if !validGrantAction(a) || scope == "group" || scope != "none" && !validGrantScope(a, scope) {
			return t, AtSourcePath("/objects/actions/"+escapePointer(a), fmt.Errorf("invalid object action or scope"))
		}
	}
	for _, legacy := range []string{"archive", "restore"} {
		if level, ok := t.Objects.Actions[legacy]; ok {
			t.Objects.Actions["delete"] = widerLevel(t.Objects.Actions["delete"], level)
			delete(t.Objects.Actions, legacy)
		}
	}
	for _, section := range []string{"admin", "files"} {
		space := t.Admin
		if section == "files" {
			space = t.Files
		}
		for _, name := range slices.Sorted(maps.Keys(space)) {
			actions := space[name]
			location := "/" + section + "/" + escapePointer(name)
			if !ValidResourceKey(name) || len(actions) == 0 {
				return t, AtSourcePath(location, fmt.Errorf("invalid resource or empty action set"))
			}
			for _, a := range slices.Sorted(maps.Keys(actions)) {
				if !ValidResourceKey(a) {
					return t, AtSourcePath(location+"/"+escapePointer(a), fmt.Errorf("invalid action name"))
				}
			}
		}
	}
	return t, nil
}

// ObjectPolicy is the seed for the factory generator and the instance publisher.
func (t RoleTemplate) ObjectPolicy(role string) map[string]any {
	grants := map[string]any{}
	for a, scope := range t.Objects.Actions {
		if scope != "none" {
			grants[a] = map[string]any{scope: map[string]any{}}
		}
	}
	return map[string]any{"$ownerField": t.Objects.OwnerField, role: grants}
}
func (t RoleTemplate) ResourcePolicy(space, key string, allowed []string) (map[string]any, error) {
	table := t.Admin
	if space == "files" {
		table = t.Files
	} else if space != "admin" {
		return nil, fmt.Errorf("unknown resource namespace %s", space)
	}
	actions, ok := table[key]
	if !ok || !slices.Equal(slices.Sorted(maps.Keys(actions)), slices.Sorted(slices.Values(allowed))) {
		return nil, fmt.Errorf("template and supported actions disagree for %s/%s", space, key)
	}
	grants := map[string]any{}
	for a, grant := range actions {
		if grant {
			grants[a] = map[string]any{}
		}
	}
	return grants, nil
}

// RoleCopy identifies the accepted snapshot and the new custom role.
// The server derives every grant from the source, never from the client.
type RoleCopy struct {
	Revision string `json:"revision"`
	Key      string `json:"key"`
	Name     string `json:"name"`
}

// RoleView is the editable materialized role. The factory migration witness
// stays in the source snapshot and is never part of a browser request.
type RoleView struct {
	Revision   string       `json:"revision"`
	Definition RoleTemplate `json:"definition"`
}

// RoleInspection exposes only the selected role to a reader or editor. Unlike
// the complete object editor it contains no grants for other roles.
type RoleInspection struct {
	Protected bool `json:"protected"`
	RoleView
	RoleID   string               `json:"roleId"`
	Policies map[string]ObjectACL `json:"policies"`
}

// EmptyRoleDefinition includes every supported operation, even on an
// installation whose General settings were customized before the upgrade.
func (c *Catalog) EmptyRoleDefinition() RoleTemplate {
	var def RoleTemplate
	def.Objects.OwnerField = "createdBy"
	def.Objects.Actions = map[string]string{}
	for _, action := range objectActions {
		def.Objects.Actions[action] = "none"
	}
	denied := func(space string) map[string]map[string]bool {
		resources := map[string]map[string]bool{}
		for resource, actions := range c.resourcePolicies[space] {
			resources[resource] = map[string]bool{}
			for action := range actions {
				resources[resource][action] = false
			}
		}
		return resources
	}
	def.Admin, def.Files = denied("admin"), denied("files")
	if c.ValidResourceAction("admin", "outgoing", "read") {
		def.UpgradeSettings(false)
	}
	return def
}

// EffectiveRoleDefinition applies the current resource grants to a detached
// copy of the template, preserving the legacy object settings for round trips.
func (c *Catalog) EffectiveRoleDefinition(key string) (RoleTemplate, bool) {
	def, ok := c.RoleDefinition(key)
	id := c.roleKeys.byKey[key]
	if !ok || id == "" {
		return RoleTemplate{}, false
	}
	// Resource files can contain independently authored overrides. Display
	// what an assignment actually contributes, including explicit denials.
	for space, resources := range map[string]map[string]map[string]bool{"admin": def.Admin, "files": def.Files} {
		for resource, actions := range resources {
			for action := range actions {
				actions[action] = c.resourcePolicies[space][resource][action][id]
			}
		}
	}
	return def, true
}

// InspectRole projects only the selected role. Its object grants and revision
// come from the same publication even when the editor spans multiple tabs.
func (c *Catalog) InspectRole(key string) (RoleInspection, bool) {
	def, ok := c.EffectiveRoleDefinition(key)
	if !ok {
		return RoleInspection{}, false
	}
	id := c.roleKeys.byKey[key]
	view := RoleInspection{
		Protected: slices.Contains(c.ProtectedRoleIDs(), id),
		RoleView:  RoleView{Revision: c.Digest(), Definition: def},
		RoleID:    id, Policies: map[string]ObjectACL{},
	}
	selected := map[string]bool{id: true}
	for object := range c.RecordObjects() {
		if !c.ObjectUse(object).Visible {
			continue
		}
		policy, ok := c.RecordACL(object, selected)
		if ok {
			policy = CanonicalACL(policy)
			policy.AvailableScopes = c.AvailableScopes(object)
			view.Policies[object] = policy
		}
	}
	return view, true
}

// RoleDefinition returns a detached copy for the role editor.
func (c *Catalog) RoleDefinition(key string) (RoleTemplate, bool) {
	d, ok := c.roleDefinitions[key]
	if !ok {
		return RoleTemplate{}, false
	}
	return d.clone(), true
}

func (d RoleTemplate) clone() RoleTemplate {
	d.DeniedBookingResources = slices.Clone(d.DeniedBookingResources)
	d.Objects.Actions = maps.Clone(d.Objects.Actions)
	clone := func(m map[string]map[string]bool) map[string]map[string]bool {
		n := maps.Clone(m)
		for k, v := range n {
			n[k] = maps.Clone(v)
		}
		return n
	}
	d.Settings = maps.Clone(d.Settings)
	for key, section := range d.Settings {
		section.DenyRead = slices.Clone(section.DenyRead)
		section.DenyUpdate = slices.Clone(section.DenyUpdate)
		d.Settings[key] = section
	}
	d.Admin = clone(d.Admin)
	d.Files = clone(d.Files)
	return d
}
