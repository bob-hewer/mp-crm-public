package transfer

import (
	"slices"
	"testing"

	"mpcrm/internal/core/records"
)

func TestPrepareTaskCollaboration(t *testing.T) {
	type row = map[string]any
	task, assignee, list, series := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	const due = "2099-12-01T10:00:00Z"
	item := taskCatalogueRow(task, "Call")
	property(item, "values")["dueAt"] = due
	for key, id := range map[string]string{"assignee": assignee, "lists": list} {
		if err := taskLink(item, key, id); err != nil {
			t.Fatal(err)
		}
	}
	rule := row{"mode": "scheduled", "timeZone": "Europe/Moscow", "unit": "week", "interval": 2, "weekdays": []int{1, 4}, "until": "2099-12-30"}
	repeat := row{"task_id": task, "actor_id": assignee, "series_id": series, "active": true, "position": 1, "anchor_at": due, "slot_at": due, "rule": rule}
	reminder := row{"task_id": task, "recipient": assignee, "rules": []row{{"kind": "before_deadline", "minutes": 30}}}
	location := row{"task_id": task, "kind": "list"}
	data := row{"mp_task_repeat_occurrence/1": repeat, "mp_task_reminder/1": reminder, "mp_task_list_location/1": location}
	convert := func() (*RestorePlan, row) {
		t.Helper()
		plan := &RestorePlan{Sections: map[string][]byte{"records:Task": entityJSON(row{task: item}), "collaboration": entityJSON(data)}}
		if err := PrepareTaskSettings(plan); err != nil {
			t.Fatal(err)
		}
		tasks, err := sectionRows(plan.Sections, "records:Task")
		if err != nil {
			t.Fatal(err)
		}
		return plan, property(tasks[task], "values")
	}
	plan, values := convert()
	if !slices.Equal(plan.Warnings, []string{"legacy_task_repeat_timing"}) || plan.TaskTimers[task].Actor != assignee ||
		string(entityJSON(values["repeatWeekdays"])) != `["tue","fri"]` || values["repeatUntil"] != "2099-12-30T20:59:59.999999Z" || string(entityJSON(values["reminderMinutes"])) != "30" {
		t.Fatal(plan.Warnings, values)
	}
	location["kind"], location["crm_id"] = "crm", "Order"
	rule["mode"] = "after_completion"
	reminder["recipient"] = records.NewID()
	data["mp_task_repeat_occurrence/2"] = row{"task_id": task, "actor_id": assignee, "series_id": records.NewID(), "active": false, "position": 1}
	plan, values = convert()
	slices.Sort(plan.Warnings)
	if !slices.Equal(plan.Warnings, []string{"legacy_task_location", "legacy_task_reminder", "legacy_task_repeat", "legacy_task_repeat_history"}) ||
		values["importedLocation"] != "crm" || values["importedLocationObject"] != "Order" || len(plan.TaskTimers) > 0 || values["repeat"] != nil || values["reminderMinutes"] != nil {
		t.Fatal(plan.Warnings, values)
	}
	delete(data, "mp_task_repeat_occurrence/1")
	reminder["recipient"] = assignee
	for _, rules := range [][]row{
		{{"kind": "at_time", "runAt": due}},
		{{"kind": "before_start", "minutes": 15}},
	} {
		reminder["rules"] = rules
		plan, values = convert()
		if !slices.Contains(plan.Warnings, "legacy_task_reminder") || values["reminderMinutes"] != nil {
			t.Fatal(rules, plan.Warnings, values)
		}
	}
	reminder["rules"] = []row{
		{"kind": "before_deadline", "minutes": 30}, {"kind": "before_deadline", "minutes": 0},
		{"kind": "before_deadline", "minutes": 15}, {"kind": "before_deadline", "minutes": 30},
	}
	plan, values = convert()
	if slices.Contains(plan.Warnings, "legacy_task_reminder") || string(entityJSON(values["reminderMinutes"])) != "30" ||
		string(entityJSON(values["reminderOffsets"])) != `["0","15"]` {
		t.Fatal(plan.Warnings, values)
	}
}
