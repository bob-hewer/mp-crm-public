package instance

import (
	"context"
	"encoding/json"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
)

func calendarFixture(t *testing.T) *submitRecoveryFixture {
	t.Helper()
	f := newSubmitRecoveryFixture(t)
	f.db.Apply = func(_ context.Context, next *metadata.Catalog, _ bool, _ string) error {
		f.accepted = next.Digest()
		return nil
	}
	f.db.PublishObjectDefinitions = func(_ context.Context, next *metadata.Catalog, _ string, _ access.Principal, _ ...metadata.RetypeConfirmation) error {
		f.accepted = next.Digest()
		return nil
	}
	return f
}

func TestManagerCalendarSwitch(t *testing.T) {
	f := calendarFixture(t)
	ctx := t.Context()
	for object, flag := range map[string]string{"Lead": "calendarEnabled", "Incoming": "tasksEnabled"} {
		docs := map[string]json.RawMessage{object: json.RawMessage(`{"settings":{"` + flag + `":true}}`)}
		preview, err := f.service.PreviewObjects(ctx, f.accepted, docs)
		if err != nil {
			t.Fatal(err)
		}
		if changed := preview.ChangedSettings(f.service.Snapshot()); len(changed) != 1 || changed[0] != "metadata" {
			t.Fatalf("generated %s labels demanded extra permissions: %v", flag, changed)
		}
		revision, err := f.service.SubmitAs(ctx, access.Principal{}, f.accepted, docs)
		if err != nil || revision != preview.Digest() {
			t.Fatal("publication differs from preview", revision, err)
		}
		c := f.service.Snapshot()
		want := metadata.RecordSchedule{Start: "scheduleStart", End: "scheduleEnd", AllDay: "scheduleAllDay", Duration: "scheduleDuration", Deadline: "scheduleDeadline"}
		if c.TaskSchedule(object) != want || c.TasksEnabled(object) != (flag == "tasksEnabled") {
			t.Fatalf("%s: %v", object, c.TaskSchedule(object))
		}
		for key, typ := range map[string]string{"scheduleStart": "datetime", "scheduleEnd": "datetime", "scheduleAllDay": "boolean", "scheduleDuration": "duration", "scheduleDeadline": "datetime"} {
			field, _, ok := c.RecordField(object, key)
			if !ok || field.Type != typ || !c.FieldUse(object, key).ComponentOnly || c.Translations(object)["ru"].Fields[key] == "" {
				t.Fatalf("missing translated calendar component %s.%s", object, key)
			}
		}
		if c.ScheduleRole("Task", "deadline") != "deadline" || c.ScheduleRole("Task", "end") != "end" {
			t.Fatal("changed the built-in task schedule")
		}
	}
}

func TestManagerCalendarReservedKeys(t *testing.T) {
	f := calendarFixture(t)
	ctx := t.Context()
	reject := func(doc, key string) {
		t.Helper()
		_, err := f.service.PreviewObjects(ctx, f.accepted, map[string]json.RawMessage{"Lead": json.RawMessage(doc)})
		if issue, ok := metadata.ObjectChangeIssue(err); !ok || issue.Code != "reserved_name" || issue.Field != key {
			t.Errorf("manual calendar field %s: %+v (%v)", key, issue, err)
		}
	}
	for _, key := range []string{"scheduleStart", "scheduleEnd", "scheduleAllDay", "scheduleDuration", "scheduleDeadline"} {
		reject(`{"fields":{"`+key+`":{"type":"short_text"}}}`, key)
	}
	reject(`{"settings":{"calendarEnabled":true,"scheduleStartField":"appointment"},"fields":{"appointment":{"type":"datetime"}}}`, "scheduleStart")
	// A field in an old installation is not a binding, even with the same type.
	if _, err := f.service.Submit(ctx, f.accepted, map[string]json.RawMessage{"Lead": json.RawMessage(`{"fields":{"scheduleEnd":{"type":"datetime"}}}`)}); err != nil {
		t.Fatal(err)
	}
	reject(`{"settings":{"calendarEnabled":true}}`, "scheduleEnd")
}

func TestManagerCalendarRestoresBindings(t *testing.T) {
	f := calendarFixture(t)
	ctx := t.Context()
	const legacy = `{"settings":{"scheduleStartField":"arrival","taskDeadlineField":"due"},"fields":{
		"arrival":{"type":"date","settings":{"label":"Arrival"}},"due":{"type":"datetime"}}}`
	if _, err := f.service.Submit(ctx, f.accepted, map[string]json.RawMessage{"Lead": json.RawMessage(legacy)}); err != nil {
		t.Fatal(err)
	}
	change := func(enabled string) *metadata.Catalog {
		t.Helper()
		if _, err := f.service.SubmitAs(ctx, access.Principal{}, f.accepted, map[string]json.RawMessage{"Lead": json.RawMessage(`{"settings":{"calendarEnabled":` + enabled + `}}`)}); err != nil {
			t.Fatal(err)
		}
		return f.service.Snapshot()
	}
	off := change("false")
	if off.FieldUse("Lead", "arrival").Visible || off.ScheduleRole("Lead", "due") != "" {
		t.Fatal("disabled calendar still active")
	}
	if field, _, ok := off.RecordField("Lead", "arrival"); !ok || !field.Inactive() {
		t.Fatal("empty calendar field was not archived")
	}
	on := change("true")
	want := metadata.RecordSchedule{Start: "arrival", End: "scheduleEnd", Deadline: "due", DateOnly: true}
	if got := on.TaskSchedule("Lead"); got != want {
		t.Fatal("replaced legacy bindings", got)
	}
	if field, _, _ := on.RecordField("Lead", "arrival"); string(field.Settings["label"]) != `"Arrival"` || !on.FieldUse("Lead", "arrival").Visible {
		t.Fatal("lost original field", field)
	}
	if field, _, _ := on.RecordField("Lead", "scheduleEnd"); field.Type != "date" {
		t.Fatal("incompatible date-only end", field)
	}
	for _, path := range []string{"/type", "/settings/deleted", "/settings/hidden", "/settings/archived"} {
		if on.FieldSetting("Lead", "arrival", path).Editable || on.ObjectSetting("Lead", "/settings/scheduleStartField").Editable {
			t.Fatal("offered manual calendar edit", path)
		}
	}
	change("false")
	if again := change("true"); again.Digest() != on.Digest() {
		t.Fatal("repeated toggle changed the calendar definition")
	}
}

func TestManagerCalendarLeavesLegacyTaskScheduleIntactOnUnrelatedEdit(t *testing.T) {
	f := calendarFixture(t)
	ctx := t.Context()
	// Only the deadline used to be shared with the root. The user already has
	// a field called scheduleStart that belongs to a different workflow.
	const old = `{"settings":{"tasksEnabled":true,"taskDeadlineField":"due"},"fields":{
		"due":{"type":"datetime"},"scheduleStart":{"type":"short_text"}}}`
	if _, err := f.service.Submit(ctx, f.accepted, map[string]json.RawMessage{"Lead": json.RawMessage(old)}); err != nil {
		t.Fatal(err)
	}
	docs := map[string]json.RawMessage{"Lead": json.RawMessage(`{"settings":{"label":"Lead","tasksEnabled":true,"taskDeadlineField":"due"},"fields":{
		"due":{"type":"datetime"},"scheduleStart":{"type":"short_text"}}}`)}
	if _, err := f.service.SubmitAs(ctx, access.Principal{}, f.accepted, docs); err != nil {
		t.Fatal(err)
	}
	if got := f.service.Snapshot().TaskSchedule("Lead"); got != (metadata.RecordSchedule{Deadline: "due"}) {
		t.Fatal("object rename extended synchronization with Task", got)
	}
}

func TestManagerCalendarExplicitLegacyUpgrade(t *testing.T) {
	f := calendarFixture(t)
	ctx := t.Context()
	const old = `{"settings":{"tasksEnabled":true,"taskDeadlineField":"due"},"fields":{"due":{"type":"datetime"}}}`
	if _, err := f.service.Submit(ctx, f.accepted, map[string]json.RawMessage{"Lead": json.RawMessage(old)}); err != nil {
		t.Fatal(err)
	}
	const activate = `{"settings":{"tasksEnabled":true,"calendarEnabled":true,"taskDeadlineField":"due"},"fields":{"due":{"type":"datetime"}}}`
	if _, err := f.service.SubmitAs(ctx, access.Principal{}, f.accepted, map[string]json.RawMessage{"Lead": json.RawMessage(activate)}); err != nil {
		t.Fatal(err)
	}
	if got := f.service.Snapshot().TaskSchedule("Lead"); got != (metadata.RecordSchedule{Start: "scheduleStart", End: "scheduleEnd", Duration: "scheduleDuration", AllDay: "scheduleAllDay", Deadline: "due"}) {
		t.Fatal(got)
	}
}
