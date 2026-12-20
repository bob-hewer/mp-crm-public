package transfer

import (
	"maps"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
)

func TestPreparePlanningListSources(t *testing.T) {
	list, other := records.NewID(), records.NewID()
	plan := &RestorePlan{Sections: map[string][]byte{
		"records:TaskList": entityJSON(map[string]any{list: taskCatalogueRow(list, "Studio"), other: taskCatalogueRow(other, "Notes")}),
		"settings": entityJSON(map[string]any{
			"mp_task_board_list/1": map[string]any{"list_id": list, "record_owner": list, "resource_ids": []string{records.NewID()}},
			"mp_task_board_list/2": map[string]any{"list_id": other, "record_owner": other, "resource_ids": []string{}},
		}),
	}}
	if err := PrepareTaskSettings(plan); err != nil {
		t.Fatal(err)
	}
	rows, err := sectionRows(plan.Sections, "records:TaskList")
	if err != nil || property(rows[list], "values")["bookingEnabled"] != true || property(rows[other], "values")["bookingEnabled"] != nil {
		t.Fatal(rows, err)
	}
	if len(plan.WarningDetails) != 1 || plan.WarningDetails[0].Count != 1 ||
		!slices.Equal(plan.WarningDetails[0].Examples, []WarningLocation{{Object: "TaskList", Section: "task", Setting: "resource_ids"}}) {
		t.Fatal("only the list's resource selection has no equivalent", plan.WarningDetails)
	}
}

func TestPreparePlanningBoardResources(t *testing.T) {
	type data = map[string]any
	board, room := records.NewID(), records.NewID()
	plan := &RestorePlan{Sections: map[string][]byte{
		"settings": entityJSON(data{"mp_task_board/1": data{"id": board, "list_id": "Deal",
			"definition": data{"id": board, "name": "Visits", "autoResourceIds": []string{room}}}}),
	}}
	if err := PrepareTaskSettings(plan); err != nil {
		t.Fatal(err)
	}
	boards, err := sectionRows(plan.Sections, "records:TaskBoard")
	if err != nil || property(boards[board], "values")["autoBooking"] != true {
		t.Fatal(boards, err)
	}
	links, _ := property(boards[board], "relations")["resources"].([]any)
	if len(links) != 1 || links[0].(data)["target_id"] != room {
		t.Fatal(links)
	}
}

func TestPreparePlanningSourceSettings(t *testing.T) {
	plan := &RestorePlan{Sections: map[string][]byte{
		"entity:Order": []byte(`{"key":"Order","formatVersion":2,"ui":{"tasksEnabled":true}}`),
		"settings": []byte(`{"mp_task_board_list/1":{"list_id":"Order","crm_owner":"Order","revision":1,
			"record_owner":null,"resource_ids":null,"allowed_type_ids":null,"default_child_type_id":null,
			"auto_schedule_parents":false,"crm_options":{"manualBooking":true,"subtaskDepth":4}}}`),
	}}
	if err := PrepareTaskSettings(plan); err != nil || len(plan.Warnings) != 0 {
		t.Fatal("supported settings", err, plan.WarningDetails)
	}
	plan.Sections["settings"] = []byte(`{"mp_task_board_list/1":{"list_id":"Order","crm_owner":"Order",
		"allowed_type_ids":["meeting"],"default_child_type_id":"meeting","auto_schedule_parents":true,
		"crm_options":{"manualBooking":false,"subtaskDepth":2}}}`)
	if err := PrepareTaskSettings(plan); err != nil {
		t.Fatal(err)
	}
	plan.sortLocations()
	if len(plan.WarningDetails) != 1 || plan.WarningDetails[0].Code != "legacy_task_settings" || plan.WarningDetails[0].Count != 4 ||
		!slices.Equal(plan.WarningDetails[0].Examples, []WarningLocation{
			{Object: "Order", Section: "task", Setting: "allowed_type_ids"},
			{Object: "Order", Section: "task", Setting: "auto_schedule_parents"},
			{Object: "Order", Section: "task", Setting: "crm_options.subtaskDepth"},
			{Object: "Order", Section: "task", Setting: "default_child_type_id"},
		}) {
		t.Fatal("missing source-specific settings", plan.WarningDetails)
	}
}

func TestPreparePlanningAccountWithoutRole(t *testing.T) {
	user, section := records.NewID(), records.NewID()
	account := taskCatalogueRow(user, "Administrator")
	property(account, "values")["accountType"] = "human"
	if err := taskLink(account, "contact", records.NewID()); err != nil {
		t.Fatal(err)
	}
	room := taskCatalogueRow(section, "Rooms")
	property(room, "values")["kind"] = "place"
	plan := &RestorePlan{Sections: map[string][]byte{
		"records:User":            entityJSON(map[string]any{user: account}),
		"records:ResourceSection": entityJSON(map[string]any{section: room}),
	}}
	if err := PreparePlanning(plan); err != nil || len(plan.Warnings) != 0 || plan.Sections["records:Performer"] != nil {
		t.Fatal(plan.Warnings, err)
	}
}

func TestPreparePlanningRestoresHoursAndContact(t *testing.T) {
	c := entityCatalog(t, fstest.MapFS{})
	local, source, contact := records.NewID(), records.NewID(), records.NewID()
	people, places, person, room := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	engineer := records.NewID()
	task, booking, slot, single := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	type row = map[string]any
	item := func(id, name string, values row, links map[string]string) row {
		out := taskCatalogueRow(id, name)
		maps.Copy(property(out, "values"), values)
		for key, target := range links {
			if err := taskLink(out, key, target); err != nil {
				t.Fatal(err)
			}
		}
		return out
	}
	start, end := "2026-03-01T23:00:00Z", "2026-03-02T01:00:00Z"
	plan := &RestorePlan{Sections: map[string][]byte{
		"records:User":            entityJSON(row{source: item(source, "Administrator", row{"accountType": "human"}, map[string]string{"contact": contact})}),
		"records:ResourceSection": entityJSON(row{people: item(people, "Artists", row{"kind": "person"}, nil), places: item(places, "Rooms", row{"kind": "place"}, nil)}),
		"records:Performer": entityJSON(row{
			person:   item(person, "Singer", row{"timeZone": "UTC", "workingHours": []string{"7 23:00-01:00"}, "wipLimit": 2, "allBookingUsers": true}, map[string]string{"contact": contact, "section": people, "managers": source}),
			engineer: item(engineer, "Engineer", row{"timeZone": "UTC"}, map[string]string{"contact": contact, "section": people}),
		}),
		"records:PlanningResource": entityJSON(row{room: item(room, "Studio", row{"timeZone": "UTC", "capacity": 3, "showInCalendar": false, "allBookingUsers": false}, map[string]string{"section": places, "bookingUsers": source})}),
		"records:Task":             entityJSON(row{task: item(task, "Session", row{"startAt": start, "scheduledEndAt": end}, map[string]string{"assignee": source})}),
		"records:Booking":          entityJSON(row{booking: item(booking, "Session", row{"startAt": start, "scheduledEndAt": end}, map[string]string{"responsible": source})}),
		"collaboration":            entityJSON(row{"mp_board_booking_session/1": row{"task_id": task, "booking_id": booking}}),
		"records:Occupancy": entityJSON(row{
			slot:   item(slot, "Session", row{"startAt": start, "scheduledEndAt": end, "quantity": 1}, map[string]string{"booking": booking, "performer": person}),
			single: item(single, "Studio", row{"startAt": start, "scheduledEndAt": end, "quantity": 3}, map[string]string{"resource": room}),
		}),
	}}
	if err := PreparePlanning(plan); err != nil {
		t.Fatal(err)
	}
	if err := plan.resolveIdentities(map[string]string{source: local}, local); err != nil {
		t.Fatal(err)
	}
	data, err := plan.RecordRows(c)
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]ArchiveRow{}
	windows := map[string]bool{}
	for _, r := range data {
		byID[r.Ref.ID] = r
		if r.Ref.Object == "ResourceWorkingHours" {
			hours := r.Data.Columns
			if len(r.Data.Relations["resource"]) != 1 || r.Data.Relations["resource"][0].ID != person {
				t.Fatal(r)
			}
			windows[hours["name"].(string)] = true
		}
	}
	if len(windows) != 2 || !windows["7 23:00-24:00"] || !windows["1 00:00-01:00"] {
		t.Fatal(windows)
	}
	if byID[room].Data.Columns["kind"] != "place" || byID[person].Data.Columns["kind"] != "person" || byID[room].Data.Columns["capacity"] != int64(3) || byID[person].Data.Columns["taskWipLimit"] != int64(2) || byID[person].Data.Columns["wipLimit"] != nil {
		t.Fatal(byID[person], byID[room])
	}
	if byID[room].Data.Columns["allBookingUsers"] != false || byID[room].Data.Columns["allManagers"] != false ||
		byID[person].Data.Columns["allBookingUsers"] != true || byID[person].Data.Columns["allManagers"] != false {
		t.Fatal(byID[person], byID[room])
	}
	for _, check := range []struct{ id, key, want string }{{person, "contact", local}, {engineer, "contact", local}, {person, "managers", local}, {room, "bookingUsers", local}, {task, "assignee", local}, {booking, "performer", person}, {booking, "task", task}, {slot, "resource", person}} {
		links := byID[check.id].Data.Relations[check.key]
		if len(links) != 1 || links[0].ID != check.want {
			t.Fatal(check, links)
		}
	}
	generated := byID[single].Data.Relations["booking"]
	if len(generated) != 1 || generated[0].ID == booking || byID[generated[0].ID].Data.Columns["start"] != start {
		t.Fatal(generated)
	}
	if slices.Contains(plan.Warnings, "legacy_permission") || slices.Contains(plan.Warnings, "legacy_planning") || slices.Contains(plan.Warnings, "legacy_resource_calendar") || byID[room].Data.Columns["showInCalendar"] != false || byID[person].Data.Columns["showInCalendar"] != true {
		t.Fatal(plan.Warnings)
	}
}

func TestPreparePlanningRejectsInvalidOrConflictingHours(t *testing.T) {
	for _, bad := range []string{"1 00:00-00:00", "0 09:00-09:30", "8 10:00-11:00", "1 10:00-24:05", "2 24:00-14:00", "1 15:60-16:00", "1 10:30-11:00 x"} {
		if _, ok := splitWeeklyHours(bad); ok {
			t.Fatal(bad)
		}
	}
	if day, ok := splitWeeklyHours("1 10:00-00:00"); !ok || !slices.Equal(day, []planning.WorkingHours{{Weekday: 1, StartMinute: 600, EndMinute: 1440}}) {
		t.Fatal(day)
	}
	section, resource, id := records.NewID(), records.NewID(), records.NewID()
	group := taskCatalogueRow(section, "Spaces")
	property(group, "values")["kind"] = "place"
	room := taskCatalogueRow(resource, "Studio")
	if err := taskLink(room, "section", section); err != nil {
		t.Fatal(err)
	}
	maps.Copy(property(room, "values"), map[string]any{"capacity": 1, "workingHours": []string{"1 10:00-12:00"}, "timeZone": "UTC"})
	slot := taskCatalogueRow(id, "Call")
	if err := taskLink(slot, "resource", resource); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		quantity int
		start    string
	}{{2, "2026-03-02T10:00:00Z"}, {1, "2026-03-02T09:00:00Z"}} {
		maps.Copy(property(slot, "values"), map[string]any{"startAt": test.start, "scheduledEndAt": "2026-03-02T12:00:00Z", "quantity": test.quantity})
		plan := &RestorePlan{Sections: map[string][]byte{"records:PlanningResource": entityJSON(map[string]any{resource: room}), "records:ResourceSection": entityJSON(map[string]any{section: group}), "records:Occupancy": entityJSON(map[string]any{id: slot})}}
		issues := records.ValidationIssues(PreparePlanning(plan))
		if len(issues) != 1 || issues[0].Code != "legacy_planning" {
			t.Fatal(test, issues)
		}
	}
}

func TestPreparePlanningTaskModes(t *testing.T) {
	plan := &RestorePlan{Sections: map[string][]byte{"settings": []byte(`{"mp_task_type_catalog/1":{"types":[
 {"id":"arrangement","name":"Arrangement","resourceModes":{"person":"wip"}},
 {"id":"session","name":"Recording","resourceModes":{"person":"booking"}}]}}`)}}
	if err := PrepareTaskSettings(plan); err != nil || len(plan.Warnings) > 0 {
		t.Fatal(err, plan.Warnings)
	}
	rows, err := sectionRows(plan.Sections, "records:TaskType")
	if err != nil || property(rows[taskTypeID("arrangement")], "values")["personMode"] != "wip" || property(rows[taskTypeID("session")], "values")["personMode"] != "booking" {
		t.Fatal(rows, err)
	}
}
