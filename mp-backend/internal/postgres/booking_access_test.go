package postgres

import (
	"encoding/json"
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	"mpcrm/resources"
)

func TestBookingAccess(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	employee := discussionMember(t, repo, admin, "scheduler@example.com")
	role := fCreate(t, repo, admin, "Role", values{"name": "Scheduler", "key": "scheduler", "users": []any{values{"id": employee.SubjectID}}})
	resource := func(name string) records.Row {
		return fCreate(t, repo, admin, "PlanningResource", values{"name": name, "capacity": 2, "kind": "place", "timeZone": "UTC"})
	}
	room, studio := resource("Room"), resource("Studio")
	grant := func(object string, actions ...string) {
		t.Helper()
		p := records.ObjectACL{Grants: []records.RoleGrant{}}
		for _, a := range actions {
			p.Grants = append(p.Grants, records.RoleGrant{RoleID: role.ID, Action: a, Scope: "all"})
		}
		if err := repo.publishACL(ctx, admin, object, p); err != nil {
			t.Fatal(object, err)
		}
	}
	grant("PlanningResource", "read", "create", "update", "delete", "relate")
	cmd := reservationFixture(room)
	slots := planning.Availability{Interval: cmd.Interval, DurationSeconds: 900, Requirements: []planning.Requirement{{ResourceID: room.ID, Quantity: 1}}}
	if _, err := repo.Availability(ctx, employee, slots); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("resource management exposed availability", err)
	}
	if _, err := repo.ResourceBacklog(ctx, employee, planning.Backlog{}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("backlog without booking", err)
	}
	if _, err := repo.Reserve(ctx, employee, cmd); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("resource management granted booking", err)
	}
	grant("PlanningResource", "read")
	grant("Task", "read", "update", "relate")
	grant("TaskBoard", "read")
	unbooked := fCreate(t, repo, admin, "Task", values{"name": "Ordinary task"})
	request := records.Ref{Object: "PlanningResource", ID: room.ID}
	if _, err := repo.ChangeLink(ctx, employee, "Task", unbooked.ID, "requestedResources", request, true, unbooked.Version); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("resource request without booking permission", err)
	}
	for _, object := range []string{"Booking", "Occupancy"} {
		grant(object, "read", "create", "update", "delete", "relate")
	}
	publish := func(denied ...string) {
		t.Helper()
		template, err := metadata.ReadGeneralRoleTemplate(resources.Factory())
		if err != nil {
			t.Fatal(err)
		}
		template.DeniedBookingResources = denied
		raw, err := json.Marshal(template)
		if err != nil {
			t.Fatal(err)
		}
		repo.files[metadata.RoleDefinitionPath("scheduler")] = &fstest.MapFile{Data: raw}
		keys, err := repo.service.RoleKeys(ctx)
		if err != nil {
			t.Fatal(err)
		}
		cat, err := metadata.LoadWithRoleKeys(resources.Factory(), repo.files, keys)
		if err != nil {
			t.Fatal(err)
		}
		if err := repo.service.PublishCatalogExpected(ctx, cat, false, repo.catalog.Digest()); err != nil {
			t.Fatal(err)
		}
		repo.catalog = cat
		repo.service.PrepareRecordModel(cat)
	}
	publish(studio.ID)
	if _, err := repo.Update(ctx, employee, "PlanningResource", room.ID, records.Change{Version: room.Version, Values: values{"name": "Changed"}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("booking granted resource management", err)
	}
	visibleBooking, err := repo.Reserve(ctx, employee, cmd)
	if err != nil {
		t.Fatal("read-only resource should allow reservations", err)
	}
	slots.Requirements[0].ResourceID = studio.ID
	if _, err := repo.Availability(ctx, employee, slots); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("restricted availability", err)
	}
	if _, err := repo.ResourceCalendar(ctx, employee, planning.Calendar{Interval: cmd.Interval, ResourceIDs: []string{room.ID, studio.ID}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("mixed calendar", err)
	}
	cmd.Allocations = append(cmd.Allocations, reservationFixture(studio).Allocations...)
	if _, err := repo.Reserve(ctx, employee, cmd); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("mixed reservation", err)
	}

	board := fCreate(t, repo, admin, "TaskBoard", values{"name": "Manual", "resources": []any{values{"id": room.ID}, values{"id": studio.ID}}})
	task := fCreate(t, repo, admin, "Task", values{"boardId": board.ID, "name": "Session", "assigneeId": employee.SubjectID})
	candidates, err := repo.Query(ctx, employee, "PlanningResource", records.Query{
		CandidateField: "requestedResources", Source: &records.QuerySource{Object: "Task", ID: task.ID},
	})
	if err != nil || len(candidates.Items) != 1 || candidates.Items[0].ID != room.ID {
		t.Error("resource request picker", len(candidates.Items), err)
	}
	if _, err := repo.ChangeLink(ctx, employee, "Task", task.ID, "requestedResources", records.Ref{Object: "PlanningResource", ID: studio.ID}, true, task.Version); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("requested restricted resource", err)
	}
	cmd.TaskID, cmd.TaskVersion = task.ID, task.Version
	booking, err := repo.Reserve(ctx, admin, cmd)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Get(ctx, employee, "Booking", booking.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("restricted reservation leaked", err)
	}
	if rows, err := repo.TaskAssignments(ctx, employee, task.ID); err != nil || len(rows.Items) > 0 {
		t.Fatal("restricted reservation exposed on task", rows, err)
	}
	editing := slots
	editing.Requirements = []planning.Requirement{{ResourceID: room.ID, Quantity: 2}}
	editing.BookingID, editing.BookingVersion = visibleBooking.ID, visibleBooking.Version
	if free, err := repo.Availability(ctx, employee, editing); err != nil || len(free) != 0 {
		t.Fatal("hidden booking should still occupy capacity", free, err)
	}
	editing.BookingID, editing.BookingVersion = booking.ID, booking.Version
	if _, err := repo.Availability(ctx, employee, editing); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("hidden booking excluded", err)
	}
	cal, err := repo.ResourceCalendar(ctx, employee, planning.Calendar{Interval: cmd.Interval, ResourceIDs: []string{room.ID}})
	if err != nil || len(cal.Items) != 1 {
		t.Fatal("mixed reservation exposed in calendar", cal, err)
	}
	task, err = repo.Get(ctx, employee, "Task", task.ID)
	if err != nil || task.Values["name"] != "Session" {
		t.Fatal("task access lost", task, err)
	}
	if err := repo.Release(ctx, employee, planning.Release{ID: booking.ID, Version: booking.Version, TaskVersion: task.Version}); !errors.Is(err, records.ErrNotFound) && !errors.Is(err, records.ErrForbidden) {
		t.Fatal("released restricted reservation", err)
	}
	replacement := reservationFixture(room)
	replacement.ID, replacement.Version = booking.ID, booking.Version
	replacement.TaskID, replacement.TaskVersion = task.ID, task.Version
	if _, err := repo.Reserve(ctx, employee, replacement); !errors.Is(err, records.ErrNotFound) && !errors.Is(err, records.ErrForbidden) {
		t.Fatal("dropped restricted resource from reservation", err)
	}
	for _, field := range []string{"start", "end", "deadline", "duration", "allDay"} {
		if editable := task.RuleStates[field].Editable; editable == nil || *editable {
			t.Fatal("editable schedule", field)
		}
	}
	if _, err := repo.Update(ctx, employee, "Task", task.ID, records.Change{Version: task.Version, Values: values{"deadline": "2026-04-02T10:00:00Z"}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("changed deadline", err)
	}
	free := fCreate(t, repo, admin, "Task", values{"name": "Free"})
	edits := []tasks.Edit{{ID: free.ID, Version: free.Version, Values: values{"deadline": "2026-04-02T10:00:00Z"}}, {ID: task.ID, Version: task.Version, Values: values{"start": "2026-03-02T09:00:00Z"}}}
	for _, preview := range []bool{true, false} {
		if _, err := repo.TaskPlan(ctx, employee, edits, preview); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("mixed plan", preview, err)
		}
	}
	if _, err := repo.TaskPlan(ctx, employee, edits[:1], false); err != nil {
		t.Fatal("ordinary schedule blocked or partial plan persisted", err)
	}
	if _, err := repo.Update(ctx, employee, "Task", task.ID, records.Change{Version: task.Version, Values: values{"name": "New"}}); err != nil {
		t.Fatal("unrelated field", err)
	}

	deniedBoard := fCreate(t, repo, admin, "TaskBoard", values{"name": "Restricted", "resources": []any{values{"id": studio.ID}}})
	fCreate(t, repo, admin, "Task", values{"name": "Ineligible", "boardId": deniedBoard.ID})
	automatic := fCreate(t, repo, admin, "TaskBoard", values{"name": "All required", "autoBooking": true, "resources": []any{values{"id": studio.ID}, values{"id": room.ID}}})
	incomplete := fCreate(t, repo, admin, "Task", values{"name": "Incomplete set", "boardId": automatic.ID})
	for _, deferBooking := range []bool{false, true} {
		change := records.Change{Version: incomplete.Version, BookingBacklog: deferBooking, Values: values{
			"start": "2026-03-02T10:00:00Z", "end": "2026-03-02T11:00:00Z",
		}}
		if _, err := repo.Update(ctx, employee, "Task", incomplete.ID, change); !errors.Is(err, records.ErrNotFound) && !errors.Is(err, records.ErrForbidden) {
			t.Fatal("scheduled an inaccessible board resource", deferBooking, err)
		}
	}
	eligible := fCreate(t, repo, admin, "Task", values{"name": "Eligible", "boardId": board.ID})
	if pending, err := repo.ResourceBacklog(ctx, employee, planning.Backlog{}); err != nil || len(pending.Items) != 1 || pending.Items[0].ID != eligible.ID {
		t.Fatal("ineligible boards in picker", len(pending.Items), err)
	}
	grant("Booking", "read")
	if row, err := repo.Get(ctx, employee, "PlanningResource", studio.ID); err != nil || !row.BookingRestricted {
		t.Fatal("legacy reader ignored exception", row, err)
	}
	grant("Booking", "read", "create", "update", "delete", "relate")
	group := fCreate(t, repo, admin, "Group", values{"name": "Booking group", "roles": []any{values{"id": metadata.GeneralRoleID}}, "users": []any{values{"id": employee.SubjectID}}})
	// Publishing ACLs in the fixture replaces the whole policy, including
	// General. Add an independent grant through the group.
	policy, _ := repo.catalog.ObjectACL("Booking")
	policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: metadata.GeneralRoleID, Action: "read", Scope: "all"})
	if err := repo.publishACL(ctx, admin, "Booking", policy); err != nil {
		t.Fatal(err)
	}
	if row, err := repo.Get(ctx, employee, "Booking", booking.ID); err != nil || len(row.BookingActions) > 0 {
		t.Fatal("read-only booking should have no write actions", row, err)
	}
	if _, err := repo.Availability(ctx, employee, editing); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("read-only booking excluded", err)
	}
	if _, err := repo.Reserve(ctx, employee, reservationFixture(studio)); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("read-only role cancelled write exception", err)
	}
	if row, err := repo.Get(ctx, employee, "Task", task.ID); err != nil || row.RuleStates["deadline"].Editable == nil || *row.RuleStates["deadline"].Editable {
		t.Fatal("read-only role unlocked deadline", err)
	}
	if err := repo.Delete(ctx, admin, "Group", group.ID, group.Version); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Get(ctx, employee, "Booking", booking.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("removed group still grants booking", err)
	}
	publish()
	if _, err := repo.Get(ctx, employee, "Booking", booking.ID); err != nil {
		t.Fatal("removed exception still applied", err)
	}
	task, err = repo.Get(ctx, admin, "Task", task.ID)
	if err != nil || task.Values["assigneeId"] != employee.SubjectID {
		t.Fatal("booking policy changed the assignee", err)
	}
	publish(studio.ID)
	if current, err := repo.Get(ctx, admin, "Task", task.ID); err != nil || current.Version != task.Version || current.Values["assigneeId"] != employee.SubjectID {
		t.Fatal("a single resource exception changed the task", err)
	}
	grant("Task")
	if current, err := repo.Get(ctx, admin, "Task", task.ID); err != nil || current.Values["assigneeId"] != nil {
		t.Fatal("the last task grant did not release the assignment", err)
	}
	if current, err := repo.Get(ctx, admin, "Booking", booking.ID); err != nil || current.Version != booking.Version {
		t.Fatal("task access revocation changed the room reservation", err)
	}
}
