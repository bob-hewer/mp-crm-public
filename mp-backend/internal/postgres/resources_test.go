package postgres

import (
	"errors"
	"testing"
	"time"

	"mpcrm/internal/core/planning"

	"mpcrm/internal/core/records"
)

func TestResourceSetup(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	section := fCreate(t, r, p, "ResourceSection", map[string]any{"name": "Office"})
	resource := fCreate(t, r, p, "PlanningResource", map[string]any{"name": "Room", "sectionId": section.ID, "kind": "place", "timeZone": "America/New_York", "capacity": 2})
	for _, values := range []map[string]any{{"timeZone": "Invalid/Zone"}, {"capacity": 0}, {"contactId": p.SubjectID}} {
		if _, err := r.Update(ctx, p, "PlanningResource", resource.ID, records.Change{Version: resource.Version, Values: values}); !errors.Is(err, records.ErrInvalid) {
			t.Fatalf("invalid configuration %v: %v", values, err)
		}
	}
	h := fCreate(t, r, p, "ResourceWorkingHours", map[string]any{"name": "Monday", "resourceId": resource.ID, "weekday": 1, "startMinute": 540, "endMinute": 1080})
	if _, err := r.Update(ctx, p, "ResourceWorkingHours", h.ID, records.Change{Version: h.Version, Values: map[string]any{"endMinute": 540}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
	_, err := r.Create(ctx, p, "Booking", records.Change{Values: map[string]any{"name": "bypass", "start": "2026-03-01T10:00:00Z", "end": "2026-03-01T11:00:00Z"}})
	if !errors.Is(err, records.ErrForbidden) {
		t.Fatalf("direct booking: %v", err)
	}
}

func reservationFixture(resource records.Row) planning.Reservation {
	start := time.Date(2026, 3, 2, 10, 0, 0, 0, time.UTC)
	return planning.Reservation{Name: "Visit", Interval: planning.Interval{Start: start, End: start.Add(time.Hour)}, Allocations: []planning.Allocation{{ResourceID: resource.ID, Quantity: 1, ResourceVersion: resource.Version}}}
}

func TestResourceLastSlotAndRelease(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	room := fCreate(t, r, p, "PlanningResource", map[string]any{"name": "Room", "capacity": 1, "kind": "place", "timeZone": "UTC"})
	cmd := reservationFixture(room)
	query := planning.Availability{Interval: cmd.Interval, DurationSeconds: 900, Requirements: []planning.Requirement{{ResourceID: room.ID, Quantity: 1}}}
	if got, err := r.Availability(ctx, p, query); err != nil || len(got) != 1 {
		t.Fatal(got, err)
	}
	type response struct {
		row records.Row
		err error
	}
	out := make(chan response, 2)
	start := make(chan struct{})
	for range 2 {
		go func() { <-start; row, err := r.Reserve(ctx, p, cmd); out <- response{row, err} }()
	}
	close(start)
	a, b := <-out, <-out
	if a.err != nil {
		a, b = b, a
	}
	if a.err != nil || !errors.Is(b.err, records.ErrConflict) {
		t.Fatalf("concurrent result %v, %v", a.err, b.err)
	}
	if got, err := r.Availability(ctx, p, query); err != nil || len(got) != 0 {
		t.Fatal(got, err)
	}
	if err := r.Delete(ctx, p, "Booking", a.row.ID, a.row.Version); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if err := r.Release(ctx, p, planning.Release{ID: a.row.ID, Version: a.row.Version + 1}); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
	if err := r.Release(ctx, p, planning.Release{ID: a.row.ID, Version: a.row.Version}); err != nil {
		t.Fatal(err)
	}
	if got, err := r.Availability(ctx, p, query); err != nil || len(got) != 1 {
		t.Fatal(got, err)
	}
}

func TestResourceTaskReservation(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	room := fCreate(t, r, p, "PlanningResource", map[string]any{"name": "Room", "capacity": 2, "kind": "place", "timeZone": "UTC"})
	person := fCreate(t, r, p, "PlanningResource", map[string]any{"name": "Doctor", "capacity": 1, "kind": "person", "timeZone": "UTC", "contactId": p.SubjectID})
	board := fCreate(t, r, p, "TaskBoard", map[string]any{"name": "Visits", "resources": []any{map[string]any{"id": room.ID}}, "wipLimit": 1})
	task := fCreate(t, r, p, "Task", map[string]any{"name": "Appointment", "boardId": board.ID})
	cmd := reservationFixture(person)
	cmd.TaskID, cmd.TaskVersion, cmd.PerformerID = task.ID, task.Version, person.ID
	cmd.TaskStatus = "in_progress"
	if _, err := r.Reserve(ctx, p, cmd); !errors.Is(err, records.ErrConflict) {
		t.Fatalf("missing board requirement: %v", err)
	}
	cmd.Allocations = append(cmd.Allocations, planning.Allocation{ResourceID: room.ID, Quantity: 2, ResourceVersion: room.Version})
	row, err := r.Reserve(ctx, p, cmd)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := r.Get(ctx, p, "Task", task.ID)
	if err != nil || updated.Values["assigneeId"] != p.SubjectID || updated.Values["status"] != "in_progress" || updated.Values["start"] == nil {
		t.Fatal(updated, err)
	}
	if _, err := r.Update(ctx, p, "Task", task.ID, records.Change{Version: updated.Version, Values: map[string]any{"start": "2026-03-02T09:00:00Z", "duration": 7200}}); !errors.Is(err, records.ErrConflict) {
		t.Fatalf("direct reschedule: %v", err)
	}
	if _, err := r.Update(ctx, p, "PlanningResource", room.ID, records.Change{Version: room.Version, Values: map[string]any{"capacity": 1}}); !errors.Is(err, records.ErrConflict) {
		t.Fatalf("capacity: %v", err)
	}
	if _, err := r.Update(ctx, p, "PlanningResource", person.ID, records.Change{Version: person.Version, Values: map[string]any{"contactId": nil}}); !errors.Is(err, records.ErrConflict) {
		t.Fatalf("identity: %v", err)
	}
	cmd.ID, cmd.Version, cmd.TaskVersion = row.ID, row.Version, updated.Version
	cmd.Allocations[1].Quantity = 1
	changed, err := r.Reserve(ctx, p, cmd)
	if err != nil || changed.Version <= row.Version {
		t.Fatal(changed, err)
	}
	if _, err := r.Reserve(ctx, p, cmd); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatalf("stale edit: %v", err)
	}
	current, err := r.Get(ctx, p, "Task", task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.Release(ctx, p, planning.Release{ID: changed.ID, Version: changed.Version, TaskVersion: current.Version}); err != nil {
		t.Fatal(err)
	}
	current, err = r.Get(ctx, p, "Task", task.ID)
	if err != nil || current.Values["start"] != nil || current.Values["end"] != nil {
		t.Fatal(current, err)
	}
}

func TestResourceCalendarAndBacklog(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	room := fCreate(t, r, p, "PlanningResource", map[string]any{"name": "Room", "capacity": 2, "wipLimit": 1, "kind": "place", "timeZone": "UTC"})
	task := fCreate(t, r, p, "Task", map[string]any{"name": "Appointment"})
	if page, err := r.ResourceBacklog(ctx, p, planning.Page{}); err != nil || len(page.Items) != 1 || page.Items[0].ID != task.ID {
		t.Fatal(page, err)
	}
	cmd := reservationFixture(room)
	cmd.TaskID, cmd.TaskVersion = task.ID, task.Version
	row, err := r.Reserve(ctx, p, cmd)
	if err != nil {
		t.Fatal(err)
	}
	if page, err := r.ResourceBacklog(ctx, p, planning.Page{}); err != nil || len(page.Items) != 0 {
		t.Fatal(page, err)
	}
	if page, err := r.TaskAssignments(ctx, p, task.ID); err != nil || len(page.Items) != 1 || page.Items[0].ID != row.ID {
		t.Fatal(page, err)
	}
	query := planning.Calendar{Interval: cmd.Interval, ResourceIDs: []string{room.ID}}
	page, err := r.ResourceCalendar(ctx, p, query)
	if err != nil || len(page.Items) != 1 || page.Items[0].Values["bookingId"] != row.ID {
		t.Fatal(page, err)
	}
	if err := r.Delete(ctx, p, "Occupancy", page.Items[0].ID, page.Items[0].Version); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := r.Reserve(ctx, p, reservationFixture(room)); !errors.Is(err, records.ErrConflict) {
		t.Fatalf("wip limit: %v", err)
	}
	query.Start, query.End = cmd.End, cmd.End.Add(time.Hour)
	if page, err := r.ResourceCalendar(ctx, p, query); err != nil || len(page.Items) != 0 {
		t.Fatal(page, err)
	}
}

func TestResourceAvailabilityIncludesPrivateOccupancies(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	r := repo.RecordRepository
	room := fCreate(t, r, admin, "PlanningResource", map[string]any{"name": "Room", "capacity": 1, "kind": "place", "timeZone": "UTC"})
	cmd := reservationFixture(room)
	row, err := r.Reserve(ctx, admin, cmd)
	if err != nil {
		t.Fatal(err)
	}
	actor := discussionMember(t, repo, admin, "calendar@example.com")
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Reader", "key": "calendar", "users": []any{map[string]any{"id": actor.SubjectID}}})
	for obj, scope := range map[string]string{"PlanningResource": "all", "Occupancy": "own", "Booking": "own"} {
		if err := repo.publishACL(ctx, admin, obj, records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: scope}}}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := r.Get(ctx, actor, "Booking", row.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	page, err := r.ResourceCalendar(ctx, actor, planning.Calendar{Interval: cmd.Interval, ResourceIDs: []string{room.ID}})
	if err != nil || len(page.Items) != 0 {
		t.Fatal(page, err)
	}
	q := planning.Availability{Interval: cmd.Interval, DurationSeconds: 60, Requirements: []planning.Requirement{{ResourceID: room.ID, Quantity: 1}}}
	if got, err := r.Availability(ctx, actor, q); err != nil || len(got) != 0 {
		t.Fatal(got, err)
	}
	if err := r.Release(ctx, actor, planning.Release{ID: row.ID, Version: row.Version}); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	if err := repo.publishACL(ctx, admin, "PlanningResource", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all", Fields: []string{"name"}}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Availability(ctx, actor, q); !errors.Is(err, records.ErrForbidden) {
		t.Fatalf("hidden capacity allowed: %v", err)
	}
}

func TestResourceBoardWIPRollsBackReservation(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	room := fCreate(t, r, p, "PlanningResource", map[string]any{"name": "Room", "capacity": 1, "kind": "place", "timeZone": "UTC"})
	board := fCreate(t, r, p, "TaskBoard", map[string]any{"name": "Visits", "wipLimit": 1})
	fCreate(t, r, p, "Task", map[string]any{"name": "First", "boardId": board.ID, "status": "in_progress"})
	task := fCreate(t, r, p, "Task", map[string]any{"name": "Next", "boardId": board.ID})
	cmd := reservationFixture(room)
	cmd.TaskID, cmd.TaskVersion, cmd.TaskStatus = task.ID, task.Version, "in_progress"
	if _, err := r.Reserve(ctx, p, cmd); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
	if got, err := r.Get(ctx, p, "Task", task.ID); err != nil || got.Version != task.Version || got.Values["start"] != nil {
		t.Fatal(got, err)
	}
	if page, err := r.ResourceCalendar(ctx, p, planning.Calendar{Interval: cmd.Interval, ResourceIDs: []string{room.ID}}); err != nil || len(page.Items) != 0 {
		t.Fatal(page, err)
	}
}

func TestResourceWorkingHoursAndTransfer(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	room := fCreate(t, r, p, "PlanningResource", map[string]any{"name": "Room", "capacity": 1, "kind": "place", "timeZone": "UTC"})
	other := fCreate(t, r, p, "PlanningResource", map[string]any{"name": "Other", "capacity": 1, "kind": "place", "timeZone": "UTC"})
	hours := fCreate(t, r, p, "ResourceWorkingHours", map[string]any{"name": "Morning", "resourceId": room.ID, "weekday": 1, "startMinute": 600, "endMinute": 660})
	fCreate(t, r, p, "ResourceWorkingHours", map[string]any{"name": "Noon", "resourceId": room.ID, "weekday": 1, "startMinute": 720, "endMinute": 780})
	cmd := reservationFixture(room)
	outside := reservationFixture(room)
	outside.Start, outside.End = cmd.End, cmd.End.Add(time.Hour)
	if _, err := r.Reserve(ctx, p, outside); !errors.Is(err, records.ErrConflict) {
		t.Fatal(err)
	}
	row, err := r.Reserve(ctx, p, cmd)
	if err != nil {
		t.Fatal(err)
	}
	for _, change := range []map[string]any{{"startMinute": 620}, {"resourceId": other.ID}} {
		if _, err = r.Update(ctx, p, "ResourceWorkingHours", hours.ID, records.Change{Version: hours.Version, Values: change}); !errors.Is(err, records.ErrConflict) {
			t.Fatal(change, err)
		}
	}
	cmd.ID, cmd.Version = row.ID, row.Version
	cmd.Allocations = reservationFixture(other).Allocations
	cmd.Allocations[0].ResourceVersion++
	if _, err = r.Reserve(ctx, p, cmd); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
	cmd.Allocations[0].ResourceVersion = other.Version
	if _, err = r.Reserve(ctx, p, cmd); err != nil {
		t.Fatal(err)
	}
	if _, err = r.Reserve(ctx, p, reservationFixture(room)); err != nil {
		t.Fatalf("old resource still busy: %v", err)
	}
	if _, err = r.Reserve(ctx, p, reservationFixture(other)); !errors.Is(err, records.ErrConflict) {
		t.Fatal(err)
	}
}
