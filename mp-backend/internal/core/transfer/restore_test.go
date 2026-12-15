package transfer

import (
	"slices"
	"testing"
	"testing/fstest"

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
			"access_role_permission/5": rule("Removed", "read", "", "all"),
			"access_role_permission/6": rule("Book", "delete", "", "group"),
			"access_role_permission/7": rule("$admin.settings", "update", "", "all"),
		})},
	}
	if err := plan.permissions(); err != nil {
		t.Fatal(err)
	}
	slices.Sort(plan.Warnings)
	if !slices.Equal(plan.Warnings, []string{"legacy_permission_admin", "legacy_permission_object", "legacy_permission_scope"}) {
		t.Fatal(plan.Warnings)
	}
	for index, expected := range []WarningLocation{
		{Role: "reader", Section: "permissions", Setting: "settings.update"},
		{Role: "reader", Section: "permissions", Setting: "read", Object: "Removed"},
		{Role: "reader", Section: "permissions", Setting: "delete", Object: "Book"},
	} {
		if !slices.Equal(plan.WarningDetails[index].Examples, []WarningLocation{expected}) {
			t.Fatal(plan.WarningDetails)
		}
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
	if !seen["read"] || !seen["create"] || !seen["update"] || !plan.Admin[role]["jobs"]["update"] || !plan.Admin[role]["jobs"]["create"] || !plan.Admin[role]["jobs"]["read"] || plan.Admin[role]["metadata"]["update"] {
		t.Fatal("missing wildcard action")
	}
	if len(plan.Policies["Book"].Grants) != 1 {
		t.Fatal("unrelated grants added")
	}
}

func TestRestoreArchiveObjectOptions(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	for _, tc := range []struct {
		ui       string
		warnings []string
	}{
		{`{"tasksEnabled":false,"bookingEnabled":false,"recordOpenMode":"page"}`, nil},
		{`{"recordOpenMode":"side_panel","recordOpening":{"table":{"view":"standard_modal"}}}`, nil},
		{`{"tasksEnabled":true,"bookingEnabled":true,"schedule":{"mapping":{"startField":"from"}}}`,
			[]string{"legacy_object_schedule"}},
		{`{"unrecognized":true}`, []string{"legacy_ui_object"}},
	} {
		plan := RestorePlan{Policies: map[string]metadata.ObjectACL{}}
		sections := map[string][]byte{"entity:Order": []byte(`{"formatVersion":2,"key":"Order","ui":` + tc.ui + `}`)}
		if err := plan.adaptDefinitions(cat, sections); err != nil {
			t.Fatal(err)
		}
		slices.Sort(plan.Warnings)
		if !slices.Equal(plan.Warnings, tc.warnings) {
			t.Fatal(tc.ui, plan.Warnings)
		}
	}
}

func TestRestoreArchiveMenuWarnings(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	sections := map[string][]byte{"navigation": []byte(`[
		{"id":"one","kind":"object","objectKey":"Task"},
		{"id":"two","kind":"object","objectKey":"Task"},
		{"id":"old","kind":"link","label":"Legacy","target":"/retired"}
	]`)}
	got, err := ConvertPresentation(cat, sections)
	if err != nil || !slices.Equal(got.Warnings, []string{"legacy_menu_duplicate", "legacy_menu_link"}) {
		t.Fatal(err, got.Warnings)
	}
}

func TestRestoreArchiveScheduleBindings(t *testing.T) {
	files := fstest.MapFS{}
	cat := entityCatalog(t, files)
	source := map[string][]byte{"entity:Order": []byte(`{"formatVersion":2,"key":"Order","titleField":"name",
		"fields":{"name":{"type":"short_text","required":true},"begin":{"type":"datetime"},"finish":{"type":"datetime"},"due":{"type":"datetime"},"day":{"type":"boolean"},"seconds":{"type":"duration"}},
		"ui":{"tasksEnabled":true,"bookingEnabled":true,"schedule":{"mapping":{"enabled":true,"startField":"begin","endField":"finish","durationField":"seconds","allDayField":"day"}},"taskDeadlineField":"due"}}`)}
	plan := RestorePlan{Policies: map[string]metadata.ObjectACL{}}
	if err := plan.adaptDefinitions(cat, source); err != nil || len(plan.Warnings) != 0 {
		t.Fatal(err, plan.Warnings)
	}
	c := publishEntities(t, cat, files, source)
	s := c.TaskSchedule("Order")
	if s.Start != "begin" || s.End != "finish" || s.Deadline != "due" || s.Duration != "seconds" || s.AllDay != "day" || !c.TasksEnabled("Order") || !c.BookingEnabled("Order") {
		t.Fatal(s)
	}
}

func TestRestoreArchiveBoardSourceOverride(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	for _, tc := range []struct {
		manual    any
		resources []string
		want      bool
	}{
		{nil, nil, true}, {false, nil, false}, {true, nil, true}, {false, []string{records.NewID()}, true},
	} {
		plan := RestorePlan{Policies: map[string]metadata.ObjectACL{}, Sections: map[string][]byte{"settings": entityJSON(map[string]any{
			"mp_task_board_list/1": map[string]any{"list_id": "Order", "crm_owner": "Order", "crm_options": map[string]any{"manualBooking": tc.manual}, "resource_ids": tc.resources},
		})}}
		defs := map[string][]byte{"entity:Order": []byte(`{"formatVersion":2,"key":"Order","ui":{"tasksEnabled":true,"bookingEnabled":true}}`)}
		if err := plan.adaptDefinitions(cat, defs); err != nil {
			t.Fatal(err)
		}
		doc, err := sectionRows(defs, "entity:Order")
		if err != nil || property(doc, "ui")["bookingEnabled"] != tc.want {
			t.Fatal(tc, err, doc)
		}
	}
}

func TestRestoreArchiveBoardSourceWithoutUI(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	plan := RestorePlan{Policies: map[string]metadata.ObjectACL{}, Sections: map[string][]byte{
		"settings": []byte(`{"mp_task_board_list/1":{"list_id":"Order","crm_owner":"Order","crm_options":{"manualBooking":true}}}`),
	}}
	defs := map[string][]byte{"entity:Order": []byte(`{"formatVersion":2,"key":"Order"}`)}
	if err := plan.adaptDefinitions(cat, defs); err != nil {
		t.Fatal(err)
	}
	doc, err := sectionRows(defs, "entity:Order")
	ui := property(doc, "ui")
	if err != nil || ui["bookingEnabled"] != true || ui["tasksEnabled"] != nil {
		t.Fatal("retain the override without implicitly enabling tasks", err, doc)
	}
}

func TestRestoreArchiveDuplicateBoardSource(t *testing.T) {
	plan := RestorePlan{Sections: map[string][]byte{
		"settings": []byte(`{"mp_task_board_list/1":{"list_id":"Order","crm_owner":"Order"},
			"mp_task_board_list/2":{"list_id":"Order","crm_owner":"Order"}}`),
	}}
	if _, err := plan.bookingSources(); err == nil {
		t.Fatal("duplicate owners without overrides must still be rejected")
	}
}
