package postgres

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestTaskListRebooking(t *testing.T) {
	for _, count := range []int{1, 2} {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			ctx := t.Context()
			r, _, admin := aclRecordFixture(t, nil)
			type values = map[string]any
			create := func(object string, data values) records.Row {
				t.Helper()
				return fCreate(t, r, admin, object, data)
			}
			worker := discussionMember(t, r, admin, "worker@example.com")
			members := []any{values{"id": worker.SubjectID}}
			create("Group", values{"name": "Readers", "roles": []any{values{"id": metadata.GeneralRoleID}}, "users": members})
			list := create("TaskList", values{"name": "Sessions", "private": true, "members": members})
			person := func(name, id string) records.Row {
				return create("PlanningResource", values{"name": name, "kind": "person", "contactId": id, "capacity": 1, "timeZone": "UTC"})
			}
			from, to := person("Engineer", worker.SubjectID), person("Producer", admin.SubjectID)
			board := create("TaskBoard", values{"name": "Studio", "listId": list.ID, "resources": []any{values{"id": from.ID}, values{"id": to.ID}}})
			bookings := map[string]records.Row{}
			for i := range count {
				task := create("Task", values{"name": fmt.Sprintf("Visit %d", i), "listId": list.ID, "boardId": board.ID})
				cmd := reservationFixture(from)
				cmd.TaskID, cmd.TaskVersion, cmd.PerformerID = task.ID, task.Version, from.ID
				cmd.Start, cmd.End = cmd.Start.Add(time.Duration(i)*time.Hour), cmd.End.Add(time.Duration(i)*time.Hour)
				booking, err := r.Reserve(ctx, admin, cmd)
				if err != nil {
					t.Fatal(err)
				}
				bookings[task.ID] = booking
			}
			check := func(changed bool) {
				t.Helper()
				who, performer := worker.SubjectID, from.ID
				if changed {
					who, performer = admin.SubjectID, to.ID
				}
				for id, original := range bookings {
					task, err := r.Get(ctx, admin, "Task", id)
					if err != nil || task.Values["assigneeId"] != who {
						t.Fatal("assignment", task, err)
					}
					booking, err := r.Get(ctx, admin, "Booking", original.ID)
					if err != nil || booking.Values["performerId"] != performer {
						t.Fatal("performer", booking, err)
					}
					if _, err := r.Get(ctx, worker, "Task", id); !changed && err != nil || changed && !errors.Is(err, records.ErrNotFound) {
						t.Fatal("membership", changed, err)
					}
				}
			}
			h := replayHTTP{recordhttp.Handler{Repository: r.RecordRepository, Snapshot: r.snapshot}, admin}
			payload := values{"version": list.Version, "values": values{"sharingEnabled": false}}
			submit := func() error {
				t.Helper()
				body, err := json.Marshal(payload)
				if err != nil {
					t.Fatal(err)
				}
				_, _, err = h.execute(t, "PATCH", "/records/TaskList/"+list.ID, string(body), records.NewID())
				return err
			}
			issues := records.ValidationIssues(submit())
			if len(issues) != 1 || issues[0].Code != "task_list_assignments" || issues[0].Params["count"] != count {
				t.Fatal(issues)
			}
			resolution := values{"revision": issues[0].Params["revision"], "assigneeId": admin.SubjectID}
			payload["assignmentResolution"] = resolution
			choices := map[string]records.Rebooking{}
			for range count {
				err := submit()
				issues = records.ValidationIssues(err)
				if len(issues) != 1 || issues[0].Code != "task_rebook" {
					t.Fatal("expected a role selection", issues, err)
				}
				id := issues[0].ID
				booking, ok := bookings[id]
				if !ok || issues[0].Params["bookingId"] != booking.ID || issues[0].Params["bookingVersion"] != booking.Version {
					t.Fatal(issues)
				}
				check(false)
				resolution["rebookings"] = choices
				choice := records.Rebooking{Booking: records.VersionedID{ID: booking.ID, Version: booking.Version + 1}, Performer: records.VersionedID{ID: to.ID, Version: to.Version}}
				choices[id] = choice
				if err := submit(); !errors.Is(err, records.ErrVersionConflict) {
					t.Fatal("stale booking", err)
				}
				check(false)
				choice.Booking.Version--
				choices[id] = choice
			}
			if err := submit(); err != nil {
				t.Fatal("confirmed rebooking", err)
			}
			check(true)
		})
	}
}

func TestBookingAssigneeClearsOnlyThePerformer(t *testing.T) {
	ctx := t.Context()
	r, _, admin := recordFixture(t, nil)
	type values = map[string]any
	create := func(object string, data values) records.Row {
		t.Helper()
		return fCreate(t, r, admin, object, data)
	}
	person := create("PlanningResource", values{"name": "Engineer", "kind": "person", "contactId": admin.SubjectID, "capacity": 1, "timeZone": "UTC"})
	room := create("PlanningResource", values{"name": "Room", "kind": "place", "capacity": 1, "timeZone": "UTC"})
	mic := create("PlanningResource", values{"name": "Mic", "kind": "equipment", "capacity": 2, "timeZone": "UTC"})
	board := create("TaskBoard", values{"name": "Sessions", "autoBooking": true, "resources": []any{values{"id": person.ID}, values{"id": room.ID}, values{"id": mic.ID}}})
	task := create("Task", values{"name": "Session", "boardId": board.ID})
	cmd := reservationFixture(person)
	cmd.TaskID, cmd.TaskVersion, cmd.PerformerID = task.ID, task.Version, person.ID
	cmd.Allocations = append(cmd.Allocations, planning.Allocation{ResourceID: room.ID, ResourceVersion: room.Version, Quantity: 1},
		planning.Allocation{ResourceID: mic.ID, ResourceVersion: mic.Version, Quantity: 2})
	booking, err := r.Reserve(ctx, admin, cmd)
	if err != nil {
		t.Fatal(err)
	}
	assigned, err := r.Get(ctx, admin, "Task", task.ID)
	if err != nil || assigned.Values["assigneeId"] != admin.SubjectID {
		t.Fatal("booking must assign the linked employee", assigned, err)
	}
	change := tasks.Edit{ID: task.ID, Version: assigned.Version, Values: values{"assigneeId": nil}}
	if _, err := r.TaskPlan(ctx, admin, []tasks.Edit{change}, true); err != nil {
		t.Fatal("preview unassignment", err)
	}
	if current, err := r.Get(ctx, admin, "Booking", booking.ID); err != nil || current.Version != booking.Version {
		t.Fatal("preview must leave the booking intact", current, err)
	}
	h := replayHTTP{recordhttp.Handler{Repository: r, Snapshot: r.snapshot}, admin}
	body, err := json.Marshal(map[string]any{"changes": []tasks.Edit{change}})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if status, _, err := h.execute(t, "POST", "/tasks/apply", string(body), "unassign"); err != nil || status != 200 {
			t.Fatal("repeat unassignment", status, err)
		}
	}
	cleared, err := r.Get(ctx, admin, "Task", task.ID)
	if err != nil || cleared.Values["assigneeId"] != nil || cleared.Values["start"] != assigned.Values["start"] {
		t.Fatal("unassign without changing the schedule", cleared, err)
	}
	if _, err := r.TaskPlan(ctx, admin, []tasks.Edit{change}, false); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("stale reassignment", err)
	}
	current, err := r.Get(ctx, admin, "Booking", booking.ID)
	if err != nil || current.Version != booking.Version+1 || current.Values["performerId"] != nil {
		t.Fatal("clear the performer once", current, err)
	}
	calendar, err := r.ResourceCalendar(ctx, admin, planning.Calendar{Interval: cmd.Interval, ResourceIDs: []string{person.ID, room.ID, mic.ID}})
	if err != nil || len(calendar.Items) != 2 {
		t.Fatal("expected room and equipment", calendar, err)
	}
	for _, slot := range calendar.Items {
		if slot.Values["resourceId"] == person.ID || slot.Values["bookingId"] != booking.ID || slot.Version != 1 {
			t.Fatal("unexpected allocation change", slot)
		}
	}
}

func TestBookingAssigneeAccessLoss(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	create := func(object string, data values) records.Row {
		t.Helper()
		return fCreate(t, r, admin, object, data)
	}
	worker := discussionMember(t, r, admin, "worker@example.com")
	role := create("Role", values{"key": "planner", "name": "Planner", "users": []any{values{"id": worker.SubjectID}}})
	if err := r.publishACL(ctx, admin, "Task", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	person := create("PlanningResource", values{"name": "Engineer", "kind": "person", "contactId": worker.SubjectID, "capacity": 1, "timeZone": "UTC"})
	room := create("PlanningResource", values{"name": "Room", "kind": "place", "capacity": 1, "timeZone": "UTC"})
	board := create("TaskBoard", values{"name": "Sessions", "resources": []any{values{"id": person.ID}, values{"id": room.ID}}})
	var jobs []records.Row
	for i := range 3 {
		task := create("Task", values{"name": "Recording", "boardId": board.ID, "assigneeId": worker.SubjectID})
		cmd := reservationFixture(person)
		cmd.TaskID, cmd.TaskVersion = task.ID, task.Version
		cmd.Start, cmd.End = cmd.Start.Add(time.Duration(i)*time.Hour), cmd.End.Add(time.Duration(i)*time.Hour)
		if i != 2 {
			cmd.PerformerID = person.ID
		}
		if i != 1 {
			cmd.Allocations = append(cmd.Allocations, planning.Allocation{ResourceID: room.ID, ResourceVersion: room.Version, Quantity: 1})
		}
		if _, err := r.Reserve(ctx, admin, cmd); err != nil {
			t.Fatal(err)
		}
		jobs = append(jobs, task)
	}
	r.publishAdminPolicy(t, "tasks", `{"planner":{"read":null}}`)
	for i, task := range jobs {
		current, err := r.Get(ctx, admin, "Task", task.ID)
		if err != nil || current.Values["assigneeId"] != nil || current.Values["start"] == nil {
			t.Fatal("unassign and preserve requested time", current, err)
		}
		bookings, err := r.TaskAssignments(ctx, admin, task.ID)
		if err != nil || (len(bookings.Items) == 0) != (i == 1) {
			t.Fatal("release the parent only when no other allocations remain", bookings, err)
		}
	}
	period := reservationFixture(person).Interval
	period.End = period.End.Add(2 * time.Hour)
	calendar, err := r.ResourceCalendar(ctx, admin, planning.Calendar{Interval: period, ResourceIDs: []string{person.ID, room.ID}})
	if err != nil || len(calendar.Items) != 3 {
		t.Fatal("preserve both rooms and the unsynchronized person", calendar, err)
	}
	for _, slot := range calendar.Items {
		if slot.Values["resourceId"] == person.ID && slot.Values["start"] != "2026-03-02T12:00:00Z" {
			t.Fatal("released unsynchronized allocation", slot)
		}
	}
}

func TestBookingAssigneeReplacement(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	create := func(object string, data values) records.Row {
		t.Helper()
		return fCreate(t, r, admin, object, data)
	}
	next := discussionMember(t, r, admin, "worker@example.com")
	create("Group", values{"name": "Readers", "roles": []any{values{"id": metadata.GeneralRoleID}}, "users": []any{values{"id": next.SubjectID}}})
	person := func(name, user string) records.Row {
		return create("PlanningResource", values{"name": name, "kind": "person", "contactId": user, "capacity": 1, "timeZone": "UTC"})
	}
	engineer := person("Engineer", admin.SubjectID)
	mixer := person("Mixer", next.SubjectID)
	arranger := person("Arranger", next.SubjectID)
	room := create("PlanningResource", values{"name": "Room", "kind": "place", "capacity": 1, "timeZone": "UTC"})
	board := create("TaskBoard", values{"name": "Sessions", "resources": []any{values{"id": engineer.ID}, values{"id": room.ID}, values{"id": mixer.ID}, values{"id": arranger.ID}}})
	task := create("Task", values{"name": "Recording", "boardId": board.ID})
	cmd := reservationFixture(engineer)
	cmd.TaskID, cmd.TaskVersion, cmd.PerformerID = task.ID, task.Version, engineer.ID
	cmd.Allocations = append(cmd.Allocations, planning.Allocation{ResourceID: room.ID, ResourceVersion: room.Version, Quantity: 1})
	booking, err := r.Reserve(ctx, admin, cmd)
	if err != nil {
		t.Fatal(err)
	}
	assigned, err := r.Get(ctx, admin, "Task", task.ID)
	if err != nil {
		t.Fatal(err)
	}
	change := records.Change{Version: assigned.Version, Values: values{"assigneeId": next.SubjectID}}
	_, err = r.Update(ctx, admin, "Task", task.ID, change)
	issues := records.ValidationIssues(err)
	if len(issues) != 1 || issues[0].Code != "task_rebook" || issues[0].ID != task.ID || issues[0].Params["bookingId"] != booking.ID ||
		issues[0].Params["bookingVersion"] != booking.Version || issues[0].Params["boardId"] != board.ID {
		t.Fatal("require confirmation and choice of role", issues, err)
	}
	offBoard := person("Other", next.SubjectID)
	h := replayHTTP{recordhttp.Handler{Repository: r, Snapshot: r.snapshot}, admin}
	body := fmt.Sprintf(`{"version":%d,"values":{"assigneeId":"%s"},"rebook":{"booking":{"id":"%s","version":%d},"performer":{"id":"%s","version":%d}}}`,
		assigned.Version, next.SubjectID, booking.ID, booking.Version, mixer.ID, mixer.Version)
	plan := `{"changes":[{"id":"` + task.ID + `",` + body[1:] + `]}`
	if _, _, err := h.execute(t, "PATCH", "/records/Task/"+task.ID, strings.Replace(body, mixer.ID, offBoard.ID, 1), "wrong"); !errors.Is(err, records.ErrConflict) {
		t.Fatal("replacement must belong to the board", err)
	}
	choice := records.Rebooking{
		Booking:   records.VersionedID{ID: booking.ID, Version: booking.Version},
		Performer: records.VersionedID{ID: mixer.ID, Version: mixer.Version},
	}
	for _, version := range []*int64{&choice.Booking.Version, &choice.Performer.Version} {
		*version++
		_, err := r.Update(ctx, admin, "Task", task.ID, records.Change{Version: assigned.Version, Values: change.Values, Rebook: &choice})
		if !errors.Is(err, records.ErrVersionConflict) {
			t.Fatal("stale booking or resource should invalidate the confirmation", err)
		}
		*version--
	}
	var invalid struct{ Changes []tasks.Edit }
	if err := json.Unmarshal([]byte(strings.Replace(plan, mixer.ID, offBoard.ID, 1)), &invalid); err != nil {
		t.Fatal(err)
	}
	if _, err := r.TaskPlan(ctx, admin, invalid.Changes, true); !errors.Is(err, records.ErrConflict) {
		t.Fatal("preview must also check board membership", err)
	}
	busy, err := r.Reserve(ctx, admin, reservationFixture(arranger))
	if err != nil {
		t.Fatal(err)
	}
	var proposal struct{ Changes []tasks.Edit }
	if err := json.Unmarshal([]byte(plan), &proposal); err != nil {
		t.Fatal(err)
	}
	if _, err := r.TaskPlan(ctx, admin, proposal.Changes, true); !errors.Is(err, records.ErrConflict) {
		t.Fatal("preview of busy person", err)
	}
	if _, _, err := h.execute(t, "POST", "/tasks/apply", plan, "busy"); !errors.Is(err, records.ErrConflict) {
		t.Fatal("apply of busy person", err)
	}
	if current, err := r.Get(ctx, admin, "Task", task.ID); err != nil || current.Values["assigneeId"] != admin.SubjectID || current.Version != assigned.Version {
		t.Fatal("conflict changed assignment", current, err)
	}
	if current, err := r.Get(ctx, admin, "Booking", booking.ID); err != nil || current.Values["performerId"] != engineer.ID || current.Version != booking.Version {
		t.Fatal("conflict changed booking", current, err)
	}
	if err := r.Release(ctx, admin, planning.Release{ID: busy.ID, Version: busy.Version}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.TaskPlan(ctx, admin, proposal.Changes, true); err != nil {
		t.Fatal("preview", err)
	}
	for range 2 {
		if status, _, err := h.execute(t, "PATCH", "/records/Task/"+task.ID, body, "swap"); err != nil || status != 200 {
			t.Fatal("confirm or replay", status, err)
		}
	}
	current, err := r.Get(ctx, admin, "Task", task.ID)
	if err != nil || current.Values["assigneeId"] != next.SubjectID || current.Version != assigned.Version+1 {
		t.Fatal("reassignment", current, err)
	}
	if current, err := r.Get(ctx, admin, "Booking", booking.ID); err != nil || current.Values["performerId"] != mixer.ID || current.Version != booking.Version+1 {
		t.Fatal("replace exactly once", current, err)
	}
	calendar, err := r.ResourceCalendar(ctx, admin, planning.Calendar{Interval: cmd.Interval, ResourceIDs: []string{engineer.ID, room.ID, mixer.ID, arranger.ID}})
	if err != nil || len(calendar.Items) != 2 {
		t.Fatal("expected room and mixer", calendar, err)
	}
	for _, slot := range calendar.Items {
		if slot.Values["bookingId"] != booking.ID || slot.Values["resourceId"] != mixer.ID && (slot.Values["resourceId"] != room.ID || slot.Version != 1) {
			t.Fatal("unexpected occupancy", slot)
		}
	}
	if _, err := r.Update(ctx, admin, "PlanningResource", room.ID, records.Change{Version: room.Version, Values: values{"allBookingUsers": false}}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Update(ctx, next, "Task", task.ID, records.Change{Version: current.Version, Values: values{"assigneeId": nil}}); !errors.Is(err, records.ErrNotFound) && !errors.Is(err, records.ErrForbidden) {
		t.Fatal("a restricted room must prevent manual booking changes", err)
	}
	if after, err := r.Get(ctx, admin, "Task", task.ID); err != nil || after.Version != current.Version || after.Values["assigneeId"] != next.SubjectID {
		t.Fatal("failed release changed the assignment", after, err)
	}
}

func TestBookingAssigneeDisableSync(t *testing.T) {
	ctx := t.Context()
	r, _, admin := recordFixture(t, nil)
	type values = map[string]any
	person := fCreate(t, r, admin, "PlanningResource", values{"name": "Engineer", "kind": "person", "contactId": admin.SubjectID, "capacity": 1, "timeZone": "UTC"})
	board := fCreate(t, r, admin, "TaskBoard", values{"name": "Sessions", "resources": []any{values{"id": person.ID}}})
	task := fCreate(t, r, admin, "Task", values{"name": "Session", "boardId": board.ID})
	cmd := reservationFixture(person)
	cmd.TaskID, cmd.TaskVersion, cmd.PerformerID = task.ID, task.Version, person.ID
	booking, err := r.Reserve(ctx, admin, cmd)
	if err != nil {
		t.Fatal(err)
	}
	assigned, err := r.Get(ctx, admin, "Task", task.ID)
	if err != nil || assigned.Values["assigneeId"] != admin.SubjectID {
		t.Fatal("linked assignee", assigned, err)
	}
	cmd.ID, cmd.Version, cmd.TaskVersion, cmd.PerformerID = booking.ID, booking.Version, assigned.Version, ""
	cmd.KeepAssignee = true
	body, err := json.Marshal(cmd)
	if err != nil {
		t.Fatal(err)
	}
	h := replayHTTP{recordhttp.Handler{Repository: r, Snapshot: r.snapshot}, admin}
	if status, _, err := h.execute(t, "POST", "/planning/reservations/change", string(body), "disable"); err != nil || status != 200 {
		t.Fatal("disable sync", status, err)
	}
	current, err := r.Get(ctx, admin, "Task", task.ID)
	if err != nil || current.Values["assigneeId"] != admin.SubjectID {
		t.Fatal("keep the assignment", current, err)
	}
	if _, err := r.Update(ctx, admin, "Task", task.ID, records.Change{Version: current.Version, Values: values{"assigneeId": nil}}); err != nil {
		t.Fatal(err)
	}
	calendar, err := r.ResourceCalendar(ctx, admin, planning.Calendar{Interval: cmd.Interval, ResourceIDs: []string{person.ID}})
	if err != nil || len(calendar.Items) != 1 || calendar.Items[0].Values["bookingId"] != booking.ID {
		t.Fatal("independent occupancy", calendar, err)
	}
}
