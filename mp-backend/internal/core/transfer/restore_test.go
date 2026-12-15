package transfer

import (
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func TestRestoreArchiveSelection(t *testing.T) {
	a := Archive{sections: map[string][]byte{"records:User": {}, "entity:Order": {}, "credentials": {}, "access": {}}}
	if !a.RestoreAvailable() {
		t.Fatal("complete transfer unavailable")
	}
	a.sections["new_section"] = nil
	if a.RestoreAvailable() {
		t.Fatal("unknown section accepted")
	}
}

func TestRestoreAccountIdentities(t *testing.T) {
	admin, local, system, role := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	sections := map[string][]byte{"records:User": entityJSON(map[string]any{
		admin:  map[string]any{"values": map[string]any{"isSystemAdministrator": true, "record_id": admin}},
		system: map[string]any{"values": map[string]any{"accountType": "system", "isSystemAdministrator": true, "record_id": system}},
	}), "records:Role": entityJSON(map[string]any{role: map[string]any{"values": map[string]any{"systemKey": "general", "record_id": role}}})}
	a := Archive{sections: sections, hints: map[string]string{admin: "user:administrator", system: "user:system"}}
	ids, err := a.accountIDs(local, system)
	if err != nil || ids[admin] != local || ids[role] != metadata.GeneralRoleID {
		t.Fatal("incorrect identity rule")
	}
	a.hints[admin] = "user:system"
	if _, err := a.accountIDs(local, system); err == nil {
		t.Fatal("contradictory admin mapping")
	}
}

func TestRestoreArchivePermissionRules(t *testing.T) {
	role := records.NewID()
	rule := func(object, action, field, scope string) map[string]string {
		return map[string]string{"role_id": role, "object_key": object, "action": action, "scope": scope, "field_key": field}
	}
	plan := RestorePlan{
		Roles:    metadata.RoleKeys{"reader": role},
		Policies: map[string]metadata.ObjectACL{"Note": {OwnerField: "owner"}, "Book": {OwnerField: "author"}},
		Sections: map[string][]byte{"access": entityJSON(map[string]any{
			"access_role_permission/0": rule("*", "read", "", "all"),
			"access_role_permission/1": rule("Note", "read", "", "own"),
			"access_role_permission/2": rule("Note", "*", "", "own"),
			"access_role_permission/3": rule("Note", "update", "internal", "denied"),
			"access_role_permission/4": rule("$admin.jobs", "*", "", "all"),
		})},
	}
	if err := plan.permissions(); err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, g := range plan.Policies["Note"].Grants {
		if seen[g.Action] || g.Action == metadata.ProtectedFieldsAction {
			t.Fatal("unexpected permission", g.Action)
		}
		seen[g.Action] = true
		if g.Action == "read" && g.Scope != "all" {
			t.Fatal("wildcard and direct scopes must merge")
		}
		if (g.Action == "update" || g.Action == "create") && g.FieldAccess["internal"] != metadata.AccessNone {
			t.Fatal("field restriction lost", g.Action)
		}
	}
	if !seen["read"] || !seen["create"] || !seen["update"] || !plan.Admin[role]["jobs"]["update"] || !plan.Admin[role]["jobs"]["read"] {
		t.Fatal("missing wildcard action")
	}
	if len(plan.Policies["Book"].Grants) != 1 {
		t.Fatal("unrelated grants added")
	}
}
