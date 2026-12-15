package transfer

import (
	"maps"
	"reflect"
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

func TestRestoreArchiveTaskStatusPermissions(t *testing.T) {
	catalog := entityCatalog(t, fstest.MapFS{})
	rule := func(field, scope string) map[string]string {
		return map[string]string{"role_id": metadata.GeneralRoleID, "object_key": "Task", "action": "read", "field_key": field, "scope": scope}
	}
	for _, denied := range []string{"taskOutcome", "completed", "stageId"} {
		rows := map[string]any{"access_role_permission/0": rule("", "all")}
		for _, field := range []string{"completed", "taskOutcome", "stageId"} {
			scope := "all"
			if field == denied {
				scope = "denied"
			}
			rows["access_role_permission/"+field] = rule(field, scope)
		}
		plan := RestorePlan{Sections: map[string][]byte{"access": entityJSON(rows)}, Policies: map[string]metadata.ObjectACL{"Task": {}}}
		if err := plan.permissions(); err != nil {
			t.Fatal(denied, err)
		}
		policy := plan.Policies["Task"]
		if len(policy.Grants) != 1 || !maps.Equal(policy.Grants[0].FieldAccess, map[string]metadata.AccessLevel{"status": metadata.AccessNone}) {
			t.Fatal(denied, policy)
		}
		if _, err := catalog.ACLOverride("Task", policy); err != nil {
			t.Fatal(err)
		}
		rows["access_role_permission/again"] = rule(denied, "all")
		plan.Sections["access"] = entityJSON(rows)
		if err := plan.permissions(); err == nil {
			t.Fatal("duplicate permission accepted", denied)
		}
	}
}

func TestRestoreArchiveModulePermissions(t *testing.T) {
	general, other := metadata.GeneralRoleID, records.NewID()
	module := func(role, name, scope string) map[string]string {
		return map[string]string{"role_id": role, "object_key": "$admin." + name, "action": "read", "scope": scope}
	}
	plan := RestorePlan{Sections: map[string][]byte{"access": entityJSON(map[string]any{
		"access_role_permission/1": module(general, "crm", "all"),
		"access_role_permission/2": module(other, "tasks", "all"),
		"access_role_permission/3": module(other, "crm", "denied"),
		"access_role_permission/4": module(other, "apiKeys", "all"),
		"access_role_permission/5": module(other, "audit", "all"),
		"access_role_permission/6": module(other, "actions", "all"),
		"access_role_permission/7": map[string]string{"role_id": other, "object_key": "$admin.actions", "action": "create", "scope": "all"},
		"access_role_permission/8": map[string]string{"role_id": other, "object_key": "$admin.actions", "action": "update", "scope": "all"},
	})}, Roles: metadata.RoleKeys{"other": other}, Policies: map[string]metadata.ObjectACL{"Task": {}, "Contact": {}}}
	if err := plan.permissions(); err != nil || len(plan.Policies["Task"].Grants) != 0 || len(plan.Policies["Contact"].Grants) != 0 {
		t.Fatal(err, plan.Admin, plan.Policies)
	}
	if !plan.Admin[general]["crm"]["read"] || !plan.Admin[general]["tasks"]["read"] || plan.Admin[other]["crm"]["read"] ||
		!plan.Admin[other]["tasks"]["read"] || !maps.Equal(plan.Admin[other]["apiKeys"], map[string]bool{"read": true}) ||
		!maps.Equal(plan.Admin[other]["actions"], map[string]bool{"read": true, "create": true, "update": true}) ||
		!plan.Admin[other]["audit"]["read"] || plan.Admin[general]["audit"]["read"] || len(plan.Warnings) != 0 {
		t.Fatal(plan.Admin, plan.WarningDetails)
	}
}

func TestRestoreDelegatedAutomationAndJobPermissions(t *testing.T) {
	id := records.NewID()
	plan := RestorePlan{Admin: map[string]map[string]map[string]bool{}}
	for _, resource := range []string{"automations", "triggers", "webhooks", "audit"} {
		plan.grantAdministration(id, "operator", resource, "*")
	}
	plan.grantAdministration(id, "operator", "jobs", "create")
	grants := plan.Admin[id]
	if len(plan.Warnings) != 0 || len(grants) != 5 ||
		!maps.Equal(grants["automations"], map[string]bool{"read": true, "create": true, "update": true}) ||
		!maps.Equal(grants["audit"], map[string]bool{"read": true}) ||
		!maps.Equal(grants["webhooks"], map[string]bool{"update": true}) ||
		!maps.Equal(grants["triggers"], map[string]bool{"update": true}) ||
		!maps.Equal(grants["jobs"], map[string]bool{"create": true}) {
		t.Fatal(grants, plan.WarningDetails)
	}
	plan.grantAdministration(id, "operator", "jobs", "update")
	if len(plan.WarningDetails) != 0 || !maps.Equal(grants["jobs"], map[string]bool{"create": true, "update": true}) {
		t.Fatal("missing delegated job update", grants, plan.WarningDetails)
	}
}

func TestRestoreArchiveDelegatedPermissions(t *testing.T) {
	editor := records.NewID()
	for _, wildcard := range []bool{false, true} {
		rows := map[string]any{}
		add := func(role, resource, action, scope string) {
			rows["access_role_permission/"+role+resource] = map[string]string{
				"role_id": role, "object_key": "$admin." + resource, "action": action, "scope": scope,
			}
		}
		for resource, action := range map[string]string{"users": "read", "roles": "read", "settings": "read", "sharedFilters": "update", "jobs": "update"} {
			if wildcard {
				action = "*"
			}
			add(editor, resource, action, "all")
			add(metadata.GeneralRoleID, resource, action, "denied")
		}
		plan := RestorePlan{
			Sections: map[string][]byte{"access": entityJSON(rows)}, Roles: metadata.RoleKeys{"editor": editor},
			Identities: map[string]string{records.NewID(): metadata.GeneralRoleID},
			Policies:   map[string]metadata.ObjectACL{"User": {}, "Role": {}, "Group": {}},
		}
		if err := plan.permissions(); err != nil {
			t.Fatal(err)
		}
		grants := plan.Admin[editor]
		want := map[string]map[string]bool{
			"users": {"read": true}, "roles": {"read": true}, "metadata": {"read": true},
			"sharedFilters": {"update": true}, "jobs": {"update": true},
		}
		if wildcard {
			want["jobs"] = map[string]bool{"read": true, "create": true, "update": true}
		}
		if !reflect.DeepEqual(grants, want) {
			t.Fatal(wildcard, grants, want)
		}
		for _, policy := range plan.Policies {
			if len(policy.Grants) != 0 {
				t.Fatal("administrative grant turned into a record grant", policy)
			}
		}
		for resource, actions := range grants {
			for action := range actions {
				if value, ok := plan.Admin[metadata.GeneralRoleID][resource][action]; !ok || value {
					t.Fatal("denied action was not cleared", resource, action)
				}
			}
		}
		if !wildcard {
			if len(plan.Warnings) != 0 {
				t.Fatal(plan.WarningDetails)
			}
			continue
		}
		if len(plan.WarningDetails) != 1 || plan.WarningDetails[0].Code != "legacy_permission_admin" || plan.WarningDetails[0].Count != 3 {
			t.Fatal(plan.WarningDetails)
		}
		var unmatched []string
		for _, location := range plan.WarningDetails[0].Examples {
			unmatched = append(unmatched, location.Setting)
		}
		slices.Sort(unmatched)
		if !slices.Equal(unmatched, []string{"roles.*", "settings.*", "users.*"}) {
			t.Fatal(unmatched)
		}
	}
}

func TestRestoreArchiveUnsupportedAdministration(t *testing.T) {
	for _, entry := range [][2]string{{"settings", "update"}, {"users", "create"}, {"roles", "update"}, {"metadata", "read"}, {"metadata", "*"}} {
		plan := RestorePlan{Admin: map[string]map[string]map[string]bool{}}
		plan.grantAdministration(records.NewID(), "operator", entry[0], entry[1])
		loc := WarningLocation{Role: "operator", Section: "permissions", Setting: entry[0] + "." + entry[1]}
		if len(plan.Admin) != 0 || !slices.Equal(plan.Warnings, []string{"legacy_permission_admin"}) ||
			!slices.Equal(plan.WarningDetails[0].Examples, []WarningLocation{loc}) {
			t.Fatal(entry, plan.Admin, plan.WarningDetails)
		}
	}
}

func TestRestoreModuleWildcards(t *testing.T) {
	plan := RestorePlan{Admin: map[string]map[string]map[string]bool{}}
	for _, resource := range []string{"crm", "apiKeys", "actions"} {
		plan.grantAdministration(metadata.GeneralRoleID, metadata.GeneralRoleKey, resource, "*")
	}
	grants := plan.Admin[metadata.GeneralRoleID]
	if !grants["crm"]["read"] || !grants["tasks"]["read"] || len(grants["actions"]) != 3 ||
		len(grants["apiKeys"]) != 3 || len(plan.Warnings) != 0 {
		t.Fatal(grants, plan.Warnings)
	}
}

func TestRestoreArchivePerformerPermissions(t *testing.T) {
	catalog := entityCatalog(t, fstest.MapFS{})
	editor := records.NewID()
	rule := func(object, action, field, scope string) map[string]string {
		return map[string]string{"role_id": editor, "object_key": object, "action": action, "field_key": field, "scope": scope}
	}
	for _, withPerformer := range []bool{false, true} {
		rows := map[string]any{"access_role_permission/resource": rule("PlanningResource", "read", "", "all")}
		sections := map[string][]byte{
			"entity:PlanningResource": []byte(`{"key":"PlanningResource","formatVersion":2,"serviceManaged":true}`),
		}
		if withPerformer {
			sections["entity:Performer"] = []byte(`{"key":"Performer","formatVersion":2,"serviceManaged":true}`)
			for _, action := range legacyActions {
				rows["access_role_permission/"+action] = rule("Performer", action, "", "all")
			}
			rows["access_role_permission/field"] = rule("Performer", "read", "name", "denied")
		}
		sections["access"] = entityJSON(rows)
		plan := RestorePlan{Sections: sections, Policies: map[string]metadata.ObjectACL{}, Roles: metadata.RoleKeys{"editor": editor}}
		if err := plan.adaptDefinitions(catalog, maps.Clone(sections)); err != nil {
			t.Fatal(err)
		}
		if err := plan.permissions(); err != nil {
			t.Fatal(err)
		}
		grants := plan.Policies["PlanningResource"].Grants
		if len(plan.Warnings) != 0 || len(plan.Policies) != 1 || len(grants) != 1 || grants[0].RoleID != editor ||
			grants[0].Action != "read" || grants[0].Scope != "all" || len(grants[0].FieldAccess) != 0 {
			t.Fatal(plan.Policies, plan.WarningDetails)
		}
	}
}
