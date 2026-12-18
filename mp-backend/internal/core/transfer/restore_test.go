package transfer

import (
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/document"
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

func TestRestoreTaskDescription(t *testing.T) {
	type obj = map[string]any
	c := entityCatalog(t, fstest.MapFS{})
	id := records.NewID()
	rows := func(values obj) ([]ArchiveRow, error) {
		values["name"] = "Example"
		plan := RestorePlan{Sections: map[string][]byte{
			"records:Task": entityJSON(obj{id: obj{"identity": obj{"id": id}, "values": values, "relations": obj{}}}),
		}}
		return plan.RecordRows(c)
	}
	for _, field := range []string{"descriptionMarkdown", "description"} {
		values := obj{"description": "older", "descriptionMarkdown": nil}
		values[field] = "**text**\r\n\n# Tags"
		result, err := rows(values)
		if err != nil || len(result) != 1 {
			t.Fatalf("%s: %v, %d rows", field, err, len(result))
		}
		doc, err := document.Parse(result[0].Data.Columns["description"])
		if err != nil || doc.Text() != "**text**\n\n# Tags" {
			t.Fatalf("%s: %v, %q", field, err, doc.Text())
		}
		if _, err := rows(obj{field: "invalid\x00"}); err == nil {
			t.Fatalf("invalid %s accepted", field)
		}
	}
	result, err := rows(obj{"description": nil, "descriptionMarkdown": nil})
	if err != nil || len(result) != 1 || result[0].Data.Columns["description"] != nil {
		t.Fatal("empty description", err)
	}
}

func TestLegacyManagedTags(t *testing.T) {
	type obj = map[string]any
	admin, owner, task, entry, tag := records.NewID(), records.NewID(), records.NewID(), records.NewID(), records.NewID()
	row := func(id string, values, relations obj) []byte {
		values["record_id"] = id
		return entityJSON(obj{id: obj{"identity": obj{"id": id}, "values": values, "relations": relations}})
	}
	archive := Archive{sections: map[string][]byte{
		"entity:Tag":      []byte(`{"key":"Tag","formatVersion":2,"titleField":"name","fields":{"name":{"type":"short_text"}}}`),
		"records:Tag":     row(tag, obj{"name": "Private", "isPrivate": true}, obj{}),
		"layout:Tag:list": []byte(`{"entity":"Tag","kind":"list","formatVersion":2,"blocks":[]}`),
		"entity:TaskTag":  []byte(`{"key":"TaskTag","formatVersion":2}`),
		"records:TaskTag": row(records.NewID(), obj{"name": "Legacy"}, obj{}),
		"entity:Task": []byte(`{"key":"Task","formatVersion":2,"fields":{"tags":{"type":"relation_many"}},
			"relations":{"taskLabels":{"sourceField":"tags","kind":"many_to_many","target":"TaskTag"}}}`),
		"records:Task": row(task, obj{"name": "Task"}, obj{"taskLabels": []obj{{"source_id": task, "target_id": tag}}}),
		"entity:Entry": []byte(`{"key":"Entry","formatVersion":2,"titleField":"tags","fields":{
			"name":{"type":"short_text"},"tags":{"type":"short_text"},"note":{"type":"short_text"},
			"labels":{"type":"relation_many"},"related":{"type":"relation"}},"indexes":[{"key":"old","fields":["tags"]}],
			"relations":{"hidden":{"sourceField":"labels","kind":"many_to_many","target":"Tag"},
				"related":{"sourceField":"related","kind":"polymorphic_to_one","allowedTargets":["Tag","TaskTag","Entry"]}}}`),
		"records:Entry": row(entry, obj{"name": "Sample", "tags": "Discard", "note": "Keep"}, obj{
			"hidden":  []obj{{"source_id": entry, "target_id": tag}},
			"related": []obj{{"source_id": entry, "target_id": tag, "target_object_id": "Tag"}},
		}),
		"records:User": row(owner, obj{"isSystemAdministrator": true}, obj{}),
		"access": entityJSON(obj{
			"access_role_permission/1": obj{"role_id": metadata.GeneralRoleID, "object_key": "Tag", "action": "read", "scope": "all"},
			"access_role_permission/2": obj{"role_id": metadata.GeneralRoleID, "object_key": "Entry", "field_key": "tags", "action": "read", "scope": "denied"},
			"access_role_permission/3": obj{"role_id": metadata.GeneralRoleID, "object_key": "Entry", "action": "read", "scope": "all"},
			"access_role_permission/4": obj{"role_id": metadata.GeneralRoleID, "object_key": "Entry", "field_key": "labels", "action": "read", "scope": "all"},
		}),
		"layout:Entry:detail": []byte(`{"entity":"Entry","kind":"detail","formatVersion":3,"fields":["tags","labels","note"]}`),
		"navigation":          []byte(`[{"kind":"object","id":"a","objectKey":"Tag"},{"kind":"object","id":"b","objectKey":"Entry"}]`),
		"counters":            []byte(`{"Tag":{"count":5},"TaskTag":{"count":2},"Entry":{"count":1,"tags":{"last_value":2}}}`),
		"translations":        []byte(`{"en":{"entities":{"Tag":{"singular":"Old"},"Entry":{"fields":{"tags":"Old","labels":"Old","note":"Keep"}}}}}`),
		"collaboration": []byte(`{"mp_record_feed/a":{"object_id":"Entry","changes":{"tags":{},"labels":{},"note":{}}},
			"mp_record_feed/b":{"object_id":"Tag","changes":{"name":{}}}}`),
	}}
	archive.omitLegacyTags()
	for _, ignored := range []string{"entity:Tag", "records:Tag", "layout:Tag:list", "entity:TaskTag", "records:TaskTag"} {
		if _, ok := archive.sections[ignored]; ok {
			t.Fatal("tag section still selectable", ignored)
		}
	}
	files := fstest.MapFS{}
	current := entityCatalog(t, files)
	plan, err := archive.prepareRestore(current, admin)
	if err != nil {
		t.Fatal(err)
	}
	grants := plan.Policies["Entry"].Grants
	if len(plan.Warnings) != 0 || len(grants) != 1 || len(grants[0].FieldAccess) != 0 {
		t.Fatal(plan.Warnings, grants)
	}
	if string(plan.Sections["counters"]) != `{"Entry":{"count":1}}` {
		t.Fatal("only ordinary record counters should remain")
	}
	history, err := sectionRows(plan.Sections, "collaboration")
	if err != nil || len(history) != 1 || len(property(history["mp_record_feed/a"], "changes")) != 1 ||
		property(history["mp_record_feed/a"], "changes")["note"] == nil {
		t.Fatal(err, history)
	}
	candidate := publishLegacyCaptions(t, current, files, plan.ImportDefinitions, plan.Sections)
	if candidate.TitleField("Entry") != "name" || !slices.Equal(candidate.RelationTargets("Entry", "related"), []string{"Entry"}) {
		t.Fatal("only the ordinary title and relation target should remain")
	}
	text := candidate.Translations("Entry")["en"]
	if candidate.TagField("Entry") != "tags" || text.Fields["note"] != "Keep" || text.Fields["tags"] != "" || text.Fields["labels"] != "" {
		t.Fatal(text)
	}
	pages, refs, err := archive.rows(candidate, map[string][]byte{"records:Entry": archive.sections["records:Entry"]}, nil)
	if err != nil || len(refs) != 0 || len(pages) != 1 || pages[0][0].Values["note"] != "Keep" || pages[0][0].Values["tags"] != nil {
		t.Fatal(err, refs, pages)
	}
	rows, err := plan.RecordRows(candidate)
	if err != nil || len(rows) != 2 || len(rows[0].Data.Relations) != 0 || len(rows[1].Data.Relations) != 0 ||
		rows[0].Data.Columns["note"] != "Keep" || rows[0].Data.Columns["tags"] != nil {
		t.Fatal(err, rows)
	}
	display, err := plan.ConvertPresentation(candidate)
	if err != nil || len(display.Warnings) != 0 || len(display.Layouts) != 1 ||
		!slices.Equal(display.Layouts[0].Layout.Fields, []string{"note"}) {
		t.Fatal(err, display)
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
