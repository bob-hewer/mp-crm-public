package postgres

import (
	"errors"
	"testing"

	"mpcrm/internal/core/records"
)

func TestTaskWIPPerProfession(t *testing.T) {
	ctx := t.Context()
	r, _, admin := recordFixture(t, nil)
	role := func(name string, limit int) records.Row {
		return fCreate(t, r, admin, "PlanningResource", map[string]any{"name": name, "kind": "person", "contactId": admin.SubjectID, "capacity": 3, "timeZone": "UTC", "taskWipLimit": limit})
	}
	arranger, engineer := role("Arranger", 2), role("Engineer", 1)
	add := func(person records.Row, allowed bool) records.Row {
		t.Helper()
		row, err := r.Create(ctx, admin, "Task", records.Change{Values: map[string]any{"name": "Project", "assigneeId": admin.SubjectID, "status": "in_progress", "requestedPerformers": []any{map[string]any{"id": person.ID}}}})
		var issue *records.FieldError
		if allowed && err != nil || !allowed && (!errors.As(err, &issue) || issue.Code != "task_performer_wip") {
			t.Fatalf("expected allowed=%v for %v, got %v", allowed, person.ID, err)
		}
		return row
	}
	session := add(engineer, true)
	add(engineer, false)
	add(arranger, true)
	add(arranger, true)
	add(arranger, false)
	if _, err := r.Update(ctx, admin, "Task", session.ID, records.Change{Version: session.Version, Values: map[string]any{"status": "completed"}}); err != nil {
		t.Fatal(err)
	}
	add(engineer, true)
	add(arranger, false)
	blocked := role("Unavailable", 0)
	add(blocked, false)
}

func TestTaskWIPCategoryDefaultAndOverride(t *testing.T) {
	ctx := t.Context()
	r, _, admin := recordFixture(t, nil)
	section := fCreate(t, r, admin, "ResourceSection", map[string]any{"name": "Arrangers", "kind": "person", "requiresPresence": false, "wipLimit": 2})
	role := func(name string, override bool) records.Row {
		values := map[string]any{"name": name, "kind": "person", "contactId": admin.SubjectID, "capacity": 1, "timeZone": "UTC", "sectionId": section.ID}
		if override {
			values["taskWipLimit"] = 1
		}
		return fCreate(t, r, admin, "PlanningResource", values)
	}
	first, second := role("Main", false), role("Additional", true)
	schedule := func(person records.Row, allowed bool) {
		t.Helper()
		_, err := r.Create(ctx, admin, "Task", records.Change{Values: map[string]any{"name": "Album", "status": "in_progress", "requestedPerformers": []any{map[string]any{"id": person.ID}}}})
		var issue *records.FieldError
		if allowed && err != nil || !allowed && (!errors.As(err, &issue) || issue.Code != "task_performer_wip") {
			t.Fatalf("expected allowed=%v, got %v", allowed, err)
		}
	}
	for i := 0; i < 4; i++ {
		schedule(first, i < 2)
		schedule(second, i < 1)
	}
	folder, err := r.Get(ctx, admin, "ResourceSection", section.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = r.Update(ctx, admin, "ResourceSection", section.ID, records.Change{Version: folder.Version, Values: map[string]any{"wipLimit": 1}})
	var issue *records.FieldError
	if !errors.As(err, &issue) || issue.Code != "task_performer_wip" {
		t.Fatalf("category change ignored existing work: %v", err)
	}
	if _, err := r.Update(ctx, admin, "ResourceSection", section.ID, records.Change{Version: folder.Version, Values: map[string]any{"wipLimit": 4}}); err != nil {
		t.Fatal(err)
	}
	schedule(first, true)
	schedule(second, false)
}

func TestTaskWIPCategoryUpperBound(t *testing.T) {
	ctx := t.Context()
	r, _, admin := recordFixture(t, nil)
	for _, kind := range []string{"person", "equipment", "place"} {
		field := "wipLimit"
		v := map[string]any{"name": kind, "kind": kind, "wipLimit": 100}
		if kind == "person" {
			v["requiresPresence"] = false
			field = "taskWipLimit"
		}
		section := fCreate(t, r, admin, "ResourceSection", v)
		create := func(limit int) error {
			_, err := r.Create(ctx, admin, "PlanningResource", records.Change{Values: map[string]any{"name": kind, "kind": kind, "timeZone": "UTC", "capacity": 1, "sectionId": section.ID, field: limit}})
			return err
		}
		check := func(err error) {
			t.Helper()
			var issue *records.FieldError
			if !errors.As(err, &issue) || issue.Code != "resource_category_wip" {
				t.Fatalf("%s: allowed individual limit above category maximum: %v", kind, err)
			}
		}
		check(create(101))
		if err := create(100); err != nil {
			t.Fatal(err)
		}
		folder, err := r.Get(ctx, admin, "ResourceSection", section.ID)
		if err != nil {
			t.Fatal(err)
		}
		_, err = r.Update(ctx, admin, "ResourceSection", section.ID, records.Change{Version: folder.Version, Values: map[string]any{"wipLimit": 99}})
		check(err)
	}
}

func TestResourceCategoryWIPBookingLimit(t *testing.T) {
	ctx := t.Context()
	r, _, admin := recordFixture(t, nil)
	category := fCreate(t, r, admin, "ResourceSection", map[string]any{"name": "Studios", "kind": "place", "wipLimit": 1})
	room := func(name string) records.Row {
		return fCreate(t, r, admin, "PlanningResource", map[string]any{"name": name, "kind": "place", "sectionId": category.ID, "capacity": 3, "timeZone": "UTC"})
	}
	a, b := room("A"), room("B")
	for _, studio := range []records.Row{a, b} {
		if _, err := r.Reserve(ctx, admin, reservationFixture(studio)); err != nil {
			t.Fatal(err)
		}
		if _, err := r.Reserve(ctx, admin, reservationFixture(studio)); !errors.Is(err, records.ErrConflict) {
			t.Fatalf("expected the inherited limit of one per room: %v", err)
		}
	}
}
