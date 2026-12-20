package postgres

import (
	"errors"
	"testing"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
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

func TestResourceReservationPermissions(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	booker := discussionMember(t, r, admin, "booker@example.com")
	manager := discussionMember(t, r, admin, "manager@example.com")
	other := discussionMember(t, r, admin, "visitor@example.com")
	links := func(ids ...string) []any {
		var refs []any
		for _, id := range ids {
			refs = append(refs, map[string]any{"id": id})
		}
		return refs
	}
	fCreate(t, r, admin, "Group", map[string]any{"name": "Readers", "roles": links(metadata.GeneralRoleID), "users": links(booker.SubjectID, manager.SubjectID, other.SubjectID)})
	room := fCreate(t, r, admin, "PlanningResource", map[string]any{
		"name": "Room", "capacity": 4, "kind": "place", "timeZone": "UTC",
		"allBookingUsers": false, "allManagers": false, "bookingUsers": links(booker.SubjectID), "managers": links(manager.SubjectID),
	})
	visible, err := r.Get(ctx, other, "PlanningResource", room.ID)
	if err != nil {
		t.Fatal(err)
	}
	editor, err := r.RecordSchema(ctx, other, "PlanningResource")
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"allBookingUsers", "allManagers", "bookingUsers", "managers"} {
		if _, ok := editor.Fields[field]; ok {
			t.Fatal("protected editor field visible", field)
		}
		if _, ok := visible.Values[field]; ok {
			t.Fatal("protected value visible", field)
		}
	}
	input := records.Layout{Revision: editor.Revision, Fields: []string{"name", "managers"}, Content: []byte(`[{"groups":[{"widget":"fields","rows":[["name"],["managers"]]}]}]`)}
	if _, err := r.PutLayout(ctx, admin, "PlanningResource", "detail", input); err != nil {
		t.Fatal(err)
	}
	if _, err := r.EditorPage(ctx, other, "PlanningResource", "detail", nil, ""); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("protected shared layout visible", err)
	}
	if _, err := r.Update(ctx, other, "PlanningResource", room.ID, records.Change{Version: room.Version, Values: map[string]any{"allManagers": true}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("self-grant", err)
	}
	if _, err := r.Update(ctx, other, "PlanningResource", room.ID, records.Change{Version: room.Version, Values: map[string]any{"managers": links(other.SubjectID)}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("self-assignment", err)
	}
	cmd := reservationFixture(room)
	if _, err := r.Reserve(ctx, other, cmd); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("unlisted", err)
	}
	row, err := r.Reserve(ctx, booker, cmd)
	if err != nil {
		t.Fatal("create own", err)
	}
	cmd.ID, cmd.Version, cmd.Name = row.ID, row.Version, "Own"
	if row, err = r.Reserve(ctx, booker, cmd); err != nil {
		t.Fatal("change own", err)
	}
	cmd.Version, cmd.Name = row.Version, "Managed"
	if row, err = r.Reserve(ctx, manager, cmd); err != nil {
		t.Fatal("change another", err)
	}
	// Management cannot confer delete access on somebody else's booking.
	if err := r.Release(ctx, manager, planning.Release{ID: row.ID, Version: row.Version}); !errors.Is(err, records.ErrNotFound) && !errors.Is(err, records.ErrForbidden) {
		t.Fatal("manager exceeded graph permissions", err)
	}
	if err := r.Release(ctx, booker, planning.Release{ID: row.ID, Version: row.Version}); err != nil {
		t.Fatal("release own", err)
	}
	cmd = reservationFixture(room)
	row, err = r.Reserve(ctx, manager, cmd)
	if err != nil {
		t.Fatal("manager create", err)
	}
	cmd.ID, cmd.Version, cmd.Name = row.ID, row.Version, "Foreign"
	if _, err := r.Reserve(ctx, booker, cmd); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("change another", err)
	}
	open := fCreate(t, r, admin, "PlanningResource", map[string]any{
		"name": "Public", "capacity": 2, "kind": "place", "timeZone": "UTC",
	})
	if open.Values["allBookingUsers"] != true || open.Values["allManagers"] == true {
		t.Fatal("new resource must allow booking but not management", open.Values)
	}
	private := fCreate(t, r, admin, "PlanningResource", map[string]any{
		"name": "Private", "capacity": 2, "kind": "place", "timeZone": "UTC", "bookingUsers": links(booker.SubjectID),
	})
	if private.Values["allBookingUsers"] != false {
		t.Fatal("explicit list must remain restrictive", private.Values)
	}
	if _, err := r.Reserve(ctx, other, reservationFixture(private)); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("explicit list ignored", err)
	}
	cmd.Allocations = reservationFixture(open).Allocations
	if _, err := r.Reserve(ctx, booker, cmd); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("drop a restricted allocation", err)
	}
	if _, err := r.Reserve(ctx, other, reservationFixture(open)); err != nil {
		t.Fatal("public booking", err)
	}
	// A task's current assignee may reschedule its booking. A booker
	// outside that task cannot take it over, even on a public resource.
	board := fCreate(t, r, admin, "TaskBoard", map[string]any{"name": "Office", "resources": links(open.ID)})
	task := fCreate(t, r, admin, "Task", map[string]any{"name": "Follow-up", "boardId": board.ID, "assigneeId": booker.SubjectID})
	cmd = reservationFixture(open)
	cmd.TaskID, cmd.TaskVersion = task.ID, task.Version
	row, err = r.Reserve(ctx, admin, cmd)
	if err != nil {
		t.Fatal(err)
	}
	current, err := r.Get(ctx, admin, "Task", task.ID)
	if err != nil {
		t.Fatal(err)
	}
	cmd.ID, cmd.Version, cmd.TaskVersion, cmd.Name = row.ID, row.Version, current.Version, "Assigned"
	if _, err := r.Reserve(ctx, other, cmd); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("unassigned booker", err)
	}
	if _, err := r.Reserve(ctx, booker, cmd); err != nil {
		t.Fatal("assigned booker", err)
	}
	policy := records.ObjectACL{OwnerField: "createdBy", Grants: []records.RoleGrant{
		{RoleID: metadata.GeneralRoleID, Action: "read", Scope: "all"},
		{RoleID: metadata.GeneralRoleID, Action: "protected_fields", Scope: "all"},
		{RoleID: metadata.GeneralRoleID, Action: "update", Scope: "all", Fields: []string{"allManagers"}},
		{RoleID: metadata.GeneralRoleID, Action: "relate", Scope: "all"},
	}}
	if err := r.publishACL(ctx, admin, "PlanningResource", policy); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Update(ctx, other, "PlanningResource", room.ID, records.Change{Version: room.Version, Values: map[string]any{"allManagers": true}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("blanket flag without list write access", err)
	}
	policy.Grants[2].Fields = nil
	policy.Grants[3].Scope = "own"
	policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: metadata.GeneralRoleID, Action: "create", Scope: "all"})
	if err := r.publishACL(ctx, admin, "PlanningResource", policy); err != nil {
		t.Fatal(err)
	}
	created := fCreate(t, r, other, "PlanningResource", map[string]any{
		"name": "Own", "capacity": 4, "kind": "place", "timeZone": "UTC", "allManagers": false,
	})
	if _, err := r.Update(ctx, other, "PlanningResource", created.ID, records.Change{Version: created.Version, Values: map[string]any{"allManagers": true}}); err != nil {
		t.Fatal("own list grant with a global update scope", err)
	}
	if _, err := r.Update(ctx, other, "PlanningResource", room.ID, records.Change{Version: room.Version, Values: map[string]any{"allManagers": true}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("own list grant used on a different resource", err)
	}
}

func TestResourcePermissionsUpgrade(t *testing.T) {
	ctx := t.Context()
	db := &Service{sessionPool: testmetadata.Database(t)}
	next, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defs := next.Definitions()
	for _, field := range []string{"allBookingUsers", "bookingUsers", "allManagers", "managers"} {
		delete(defs.Objects["PlanningResource"].Fields, field)
		delete(defs.Objects["PlanningResource"].Relations, field)
		delete(defs.Protection["objects/PlanningResource"].Fields, field)
	}
	old, err := metadata.Compile(defs)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.PublishCatalog(ctx, old, true); err != nil {
		t.Fatal(err)
	}
	accounts := db.Accounts()
	if err := iam.NewRegistration(accounts).Register(ctx, "resourceadmin", "test resource upgrade", nil); err != nil {
		t.Fatal(err)
	}
	user, _, err := accounts.Credential(ctx, "resourceadmin")
	if err != nil {
		t.Fatal(err)
	}
	admin := iam.Principal{SubjectID: user}
	room := fCreate(t, newACLFixture(db, old, nil), admin, "PlanningResource", map[string]any{
		"name": "Room", "capacity": 4, "kind": "place", "timeZone": "UTC",
	})
	if err := db.PublishCatalog(ctx, next, false); err != nil {
		t.Fatal(err)
	}
	db.PrepareRecordModel(next)
	r := newACLFixture(db, next, nil)
	other := discussionMember(t, r, admin, "guest@example.com")
	fCreate(t, r, admin, "Group", map[string]any{"name": "Visitors", "roles": []any{map[string]any{"id": metadata.GeneralRoleID}}, "users": []any{map[string]any{"id": other.SubjectID}}})
	if _, err := r.Reserve(ctx, other, reservationFixture(room)); err != nil {
		t.Fatal("existing resource must retain ordinary ACLs", err)
	}
	target := records.Ref{Object: "User", ID: other.SubjectID}
	updated, err := r.ChangeLink(ctx, admin, "PlanningResource", room.ID, "bookingUsers", target, true, room.Version)
	if err != nil || updated.Values["allBookingUsers"] != false {
		t.Fatal("adding the first entry must initialize the restriction", err, updated.Values)
	}
	updated, err = r.ChangeLink(ctx, admin, "PlanningResource", room.ID, "bookingUsers", target, false, updated.Version)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.Reserve(ctx, other, reservationFixture(updated)); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("removing the final entry must not grant everyone access", err)
	}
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
	board := fCreate(t, r, p, "TaskBoard", map[string]any{"name": "Visits", "resources": []any{map[string]any{"id": room.ID}, map[string]any{"id": person.ID}}, "autoBooking": true, "wipLimit": 1})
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
	other := fCreate(t, r, p, "PlanningResource", map[string]any{"name": "Other", "capacity": 1, "kind": "place", "timeZone": "UTC"})
	empty := fCreate(t, r, p, "TaskBoard", map[string]any{"name": "Regular"})
	board := fCreate(t, r, p, "TaskBoard", map[string]any{"name": "Visits", "resources": []any{map[string]any{"id": room.ID}, map[string]any{"id": other.ID}}})
	task := fCreate(t, r, p, "Task", map[string]any{"name": "Appointment", "boardId": empty.ID, "status": "in_progress",
		"start": "2026-03-02T10:00:00Z", "end": "2026-03-02T11:00:00Z", "duration": 3600})
	if page, err := r.ResourceBacklog(ctx, p, planning.Backlog{}); err != nil || len(page.Items) != 0 {
		t.Fatal("regular board", page, err)
	}
	task, err := r.Update(ctx, p, "Task", task.ID, records.Change{Version: task.Version, Values: map[string]any{"boardId": board.ID}})
	if err != nil {
		t.Fatal(err)
	}
	cmd := reservationFixture(room)
	fCreate(t, r, p, "Task", map[string]any{"name": "Done", "boardId": board.ID, "status": "completed"})
	if page, err := r.ResourceBacklog(ctx, p, planning.Backlog{}); err != nil || len(page.Items) != 1 || page.Items[0].ID != task.ID ||
		!page.Items[0].RelationAccess["board"].CanOpen || page.Items[0].Values["boardId"] != board.ID ||
		page.Items[0].Values["start"] != "2026-03-02T10:00:00Z" || page.Items[0].Values["end"] != "2026-03-02T11:00:00Z" {
		t.Fatal("expected the requested interval before booking", page, err)
	}
	slots := planning.Availability{Interval: cmd.Interval, DurationSeconds: 3600, Requirements: []planning.Requirement{{ResourceID: room.ID, Quantity: 1}}}
	if free, err := r.Availability(ctx, p, slots); err != nil || len(free) != 1 {
		t.Fatal("the requested interval must not reserve the room", free, err)
	}
	cmd.TaskID, cmd.TaskVersion = task.ID, task.Version
	busy := reservationFixture(other)
	busy.Start, busy.End = cmd.End, cmd.End.Add(time.Hour)
	if _, err := r.Reserve(ctx, p, busy); err != nil {
		t.Fatal(err)
	}
	conflict := cmd
	conflict.Interval = busy.Interval
	conflict.Allocations = append(conflict.Allocations, busy.Allocations...)
	if _, err := r.Reserve(ctx, p, conflict); !errors.Is(err, records.ErrConflict) {
		t.Fatal("competing reservation", err)
	}
	if page, err := r.ResourceBacklog(ctx, p, planning.Backlog{}); err != nil || len(page.Items) != 1 ||
		page.Items[0].Version != task.Version || page.Items[0].Values["start"] != "2026-03-02T10:00:00Z" ||
		page.Items[0].Values["end"] != "2026-03-02T11:00:00Z" {
		t.Fatal("failed reservation changed the requested interval", page, err)
	}
	row, err := r.Reserve(ctx, p, cmd)
	if err != nil {
		t.Fatal(err)
	}
	if page, err := r.ResourceBacklog(ctx, p, planning.Backlog{}); err != nil || len(page.Items) != 0 {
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

	current, err := r.Get(ctx, p, "Task", task.ID)
	if err != nil {
		t.Fatal(err)
	}
	conflict.ID, conflict.Version, conflict.TaskVersion = row.ID, row.Version, current.Version
	if _, err := r.Reserve(ctx, p, conflict); !errors.Is(err, records.ErrConflict) {
		t.Fatal("competing edit", err)
	}
	if assignments, err := r.TaskAssignments(ctx, p, task.ID); err != nil || len(assignments.Items) != 1 ||
		assignments.Items[0].ID != row.ID || assignments.Items[0].Version != row.Version ||
		assignments.Items[0].Values["start"] != "2026-03-02T10:00:00Z" {
		t.Fatal("failed replacement changed the existing reservation", assignments, err)
	}
	// The second room is free at the original time. Only the existing
	// booking prevents another reservation for the task.
	next := reservationFixture(other)
	next.TaskID, next.TaskVersion = task.ID, current.Version
	_, err = r.Reserve(ctx, p, next)
	if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Object != "Booking" || issues[0].Field != "task" || issues[0].Code != "relation_occupied" {
		t.Fatalf("expected the task to be occupied: %v %+v", err, issues)
	}
	if err := r.Release(ctx, p, planning.Release{ID: row.ID, Version: row.Version, TaskVersion: current.Version}); err != nil {
		t.Fatal(err)
	}
	if page, err := r.TaskAssignments(ctx, p, task.ID); err != nil || len(page.Items) != 0 {
		t.Fatal(page, err)
	}
	current, err = r.Get(ctx, p, "Task", task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if page, err := r.ResourceBacklog(ctx, p, planning.Backlog{}); err != nil || len(page.Items) != 1 || page.Items[0].ID != task.ID {
		t.Fatal("released task missing from backlog", page, err)
	}
	next.TaskVersion = current.Version
	rebooked, err := r.Reserve(ctx, p, next)
	if err != nil {
		t.Fatal(err)
	}
	if page, err := r.TaskAssignments(ctx, p, task.ID); err != nil || len(page.Items) != 1 || page.Items[0].ID != rebooked.ID {
		t.Fatal(page, err)
	}
}

func TestResourceAvailabilityIncludesPrivateOccupancies(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	r := repo.RecordRepository
	room := fCreate(t, r, admin, "PlanningResource", map[string]any{"name": "Room", "capacity": 1, "kind": "place", "timeZone": "UTC"})
	person := func(name string) records.Row {
		return fCreate(t, r, admin, "PlanningResource", map[string]any{
			"name": name, "capacity": 1, "kind": "person", "contactId": admin.SubjectID, "timeZone": "UTC",
		})
	}
	roleA, roleB := person("First"), person("Second")
	cmd := reservationFixture(room)
	cmd.Allocations = append(cmd.Allocations, reservationFixture(roleA).Allocations...)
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
	q.Requirements[0].ResourceID = roleB.ID
	if got, err := r.Availability(ctx, actor, q); err != nil || len(got) != 0 {
		t.Fatal("private booking in another role must still block time", got, err)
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
	board := fCreate(t, r, p, "TaskBoard", map[string]any{"name": "Visits", "resources": []any{map[string]any{"id": room.ID}}, "wipLimit": 1})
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
