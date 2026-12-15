package transfer

import (
	"maps"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func TestRestoreArchiveTaskFolderPermissions(t *testing.T) {
	catalog := entityCatalog(t, fstest.MapFS{})
	reader, editor := metadata.GeneralRoleID, records.NewID()
	rule := func(role, object, action, field, scope string) map[string]string {
		return map[string]string{"role_id": role, "object_key": object, "action": action, "field_key": field, "scope": scope}
	}
	sections := map[string][]byte{
		"entity:TaskListFolder": []byte(`{"key":"TaskListFolder","formatVersion":2,"serviceManaged":true,"access":{"ownerField":"owner"}}`),
		"access": entityJSON(map[string]any{
			"access_role_permission/1": rule(reader, "*", "read", "", "all"),
			"access_role_permission/2": rule(reader, "TaskListFolder", "read", "position", "denied"),
			"access_role_permission/3": rule(editor, "TaskListFolder", "update", "", "all"),
			"access_role_permission/4": rule(editor, "TaskListFolder", "update", "name", "denied"),
			"access_role_permission/5": rule(editor, "TaskListFolder", "create", "", "all"),
			"access_role_permission/6": rule(editor, "TaskListFolder", "delete", "", "denied"),
		}),
	}
	restore := func() (RestorePlan, error) {
		plan := RestorePlan{Sections: sections, Policies: map[string]metadata.ObjectACL{}, Roles: metadata.RoleKeys{"editor": editor}}
		if err := plan.adaptDefinitions(catalog, maps.Clone(sections)); err != nil {
			return plan, err
		}
		err := plan.permissions()
		return plan, err
	}
	plan, err := restore()
	if err != nil || len(plan.Warnings) != 0 || len(plan.Policies) != 1 {
		t.Fatal(err, plan.Warnings, plan.Policies)
	}
	policy := plan.Policies["TaskFolder"]
	if policy.OwnerField != "owner" || len(policy.Grants) != 3 {
		t.Fatal(policy)
	}
	want := map[string]string{"read": "position", "update": "name", "create": "name"}
	for _, grant := range policy.Grants {
		if grant.Scope != "all" || (grant.RoleID == reader) != (grant.Action == "read") ||
			grant.FieldAccess[want[grant.Action]] != metadata.AccessNone {
			t.Fatal(grant)
		}
		delete(want, grant.Action)
	}
	if len(want) != 0 {
		t.Fatal(want)
	}
	sections["access"] = entityJSON(map[string]any{
		"access_role_permission/1": rule(editor, "TaskListFolder", "*", "", "all"),
		"access_role_permission/2": rule(editor, "TaskListFolder", "read", "name", "denied"),
	})
	plan, err = restore()
	policy = plan.Policies["TaskFolder"]
	if err != nil || len(plan.Warnings) != 0 || len(policy.Grants) != len(legacyActions) {
		t.Fatal(err, plan.Warnings, policy)
	}
	seen := map[string]bool{}
	for _, g := range policy.Grants {
		if g.RoleID != editor || g.Scope != "all" || seen[g.Action] || !slices.Contains(legacyActions, g.Action) ||
			g.Action == metadata.ProtectedFieldsAction || g.Action == "read" && g.FieldAccess["name"] != metadata.AccessNone {
			t.Fatal(g)
		}
		seen[g.Action] = true
	}

	// Only the explicit owner had access in v1. A distinct author must
	// not acquire the same rights during import.
	sections["records:TaskListFolder"] = []byte(`{"folder":{"identity":{"created_by_user_id":"creator"},"relations":{"owner":[{"target_id":"other"}]}}}`)
	sections["access"] = entityJSON(map[string]any{
		"access_role_permission/1": rule(editor, "TaskListFolder", "*", "", "own"),
		"access_role_permission/2": rule(reader, "TaskListFolder", "read", "", "all"),
		"access_role_permission/3": rule(reader, "TaskListFolder", "read", "owner", "denied"),
		"access_role_permission/4": rule(reader, "TaskListFolder", "read", "lists", "all"),
		"access_role_permission/5": rule(reader, "TaskListFolder", "read", "name", "denied"),
	})
	plan, err = restore()
	policy = plan.Policies["TaskFolder"]
	if err != nil || !slices.Equal(plan.Warnings, []string{"legacy_permission_folder"}) || len(policy.Grants) != 1 {
		t.Fatal(err, plan.Warnings, policy)
	}
	grant := policy.Grants[0]
	if grant.RoleID != reader || grant.Action != "read" || grant.Scope != "all" ||
		!maps.Equal(grant.FieldAccess, map[string]metadata.AccessLevel{"name": metadata.AccessNone, "owner": metadata.AccessNone, "lists": metadata.AccessAll}) {
		t.Fatal(grant)
	}
	if _, err := catalog.ACLOverride("TaskFolder", policy); err != nil {
		t.Fatal(err)
	}
	sections["records:TaskListFolder"] = []byte(`{"folder":{"identity":{"created_by_user_id":"creator"},"relations":{"owner":[{"target_id":"creator"}]}}}`)
	plan, err = restore()
	if err != nil || len(plan.Warnings) != 0 || len(plan.Policies["TaskFolder"].Grants) != len(legacyActions)+1 {
		t.Fatal(err, plan.Warnings, plan.Policies)
	}
	// A second source object with the destination name would make both
	// wildcard expansion and the assignment of named grants ambiguous.
	sections["entity:TaskFolder"] = []byte(`{"key":"TaskFolder","formatVersion":2}`)
	if _, err = restore(); err == nil {
		t.Fatal("two folder policies merged")
	}
}

func TestRestoreArchiveModulePermissions(t *testing.T) {
	for _, key := range []string{"$admin.crm", "$admin.tasks"} {
		plan := RestorePlan{Sections: map[string][]byte{"access": entityJSON(map[string]any{
			"access_role_permission/1": map[string]string{"role_id": metadata.GeneralRoleID, "object_key": key, "action": "read", "scope": "all"},
		})}}
		if err := plan.permissions(); err != nil || len(plan.Admin) != 0 || !slices.Equal(plan.Warnings, []string{"legacy_permission_module"}) {
			t.Fatal(key, err, plan.Warnings, plan.Admin)
		}
	}
}
