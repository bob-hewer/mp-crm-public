package postgres

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
)

func TestTaskPersonalListWithoutSharedManagement(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	employee := discussionMember(t, repo, admin, "employee@example.com")
	role := fCreate(t, repo, admin, "Role", values{"name": "Employee", "key": "employee", "users": []any{values{"id": employee.SubjectID}}})
	for _, object := range []string{"TaskList", "TaskFolder", "TaskBoard", "TaskStage", "TaskType", "PlanningResource", "ResourceSection", "ResourceWorkingHours", "Task"} {
		policy := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}
		if object == "Task" {
			for _, action := range []string{"create", "update", "relate"} {
				policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"})
			}
		}
		if err := repo.publishACL(ctx, admin, object, policy); err != nil {
			t.Fatal(object, err)
		}
	}
	catalog, err := repo.ObjectCatalog(ctx, employee)
	if err != nil || !slices.ContainsFunc(catalog.Items, func(item records.ObjectActions) bool {
		return item.Object == "TaskList" && slices.Contains(item.Actions, "create") && item.PersonalListsOnly
	}) {
		t.Fatal("missing personal creation flag", err)
	}
	shared := fCreate(t, repo, admin, "TaskList", values{"name": "Public"})
	list := fCreate(t, repo, employee, "TaskList", values{"name": "Music", "private": true})
	list, err = repo.Update(ctx, employee, "TaskList", list.ID, records.Change{Version: list.Version, Values: values{"name": "Studio"}})
	if err != nil || list.Values["name"] != "Studio" {
		t.Fatal(list, err)
	}
	rights, err := repo.Capabilities(ctx, employee, "TaskList", []string{shared.ID, list.ID}, false)
	if err != nil || len(rights.Items) != 2 {
		t.Fatal(rights, err)
	}
	for _, item := range rights.Items {
		if slices.Contains(item.Actions, "update") != (item.ID == list.ID) || slices.Contains(item.Actions, "delete") != (item.ID == list.ID) {
			t.Fatal("list actions", item)
		}
	}
	denied := func(operation string, err error) {
		t.Helper()
		if !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) {
			t.Fatalf("%s: %v", operation, err)
		}
	}
	_, err = repo.Update(ctx, employee, "TaskList", list.ID, records.Change{Version: list.Version, Values: values{"private": false}})
	denied("publish personal list", err)
	_, err = repo.Update(ctx, employee, "TaskList", shared.ID, records.Change{Version: shared.Version, Values: values{"private": true}})
	denied("claim shared list", err)
	denied("delete shared list", repo.Delete(ctx, employee, "TaskList", shared.ID, shared.Version))
	for _, object := range []string{"TaskList", "TaskFolder", "TaskBoard", "TaskStage", "TaskType", "PlanningResource", "ResourceSection", "ResourceWorkingHours"} {
		_, err := repo.Create(ctx, employee, object, records.Change{Values: values{"name": "Extra"}})
		denied("create "+object, err)
	}
	boards, err := repo.Query(ctx, employee, "TaskBoard", records.Query{Limit: 10, FilterText: `list has "` + list.ID + `"`})
	if err != nil || len(boards.Items) != 1 {
		t.Fatal("personal board", boards, err)
	}
	board := boards.Items[0]
	_, err = repo.Update(ctx, employee, "TaskBoard", board.ID, records.Change{Version: board.Version, Values: values{"name": "Extra"}})
	denied("rename automatic board", err)
	task := fCreate(t, repo, employee, "Task", values{"name": "Record", "listId": list.ID, "boardId": board.ID})
	if task.Values["stageId"] == nil {
		t.Fatal("automatic column missing", task)
	}
}

// A new role can start without any configured task catalog grants.
func TestTaskModuleProvidesPersonalListsOnly(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	employee := discussionMember(t, repo, admin, "employee@example.com")
	if _, err := repo.Create(ctx, employee, "TaskList", records.Change{Values: values{"name": "No access", "private": true}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("created without module", err)
	}
	fCreate(t, repo, admin, "Role", values{"name": "Employee", "key": "employee", "users": []any{values{"id": employee.SubjectID}}})
	fCreate(t, repo, admin, "TaskList", values{"name": "Existing"})
	list := fCreate(t, repo, employee, "TaskList", values{"name": "Private", "private": true})
	lists, err := repo.Query(ctx, employee, "TaskList", records.Query{Limit: 10, Fields: []string{"name", "private"}})
	if err != nil || len(lists.Items) != 1 || lists.Items[0].ID != list.ID || lists.Items[0].Values["name"] != "Private" {
		t.Fatal(lists, err)
	}
	if err := repo.Delete(ctx, employee, "TaskList", list.ID, list.Version); err != nil {
		t.Fatal("archive personal list", err)
	}
	if _, err := repo.Restore(ctx, employee, "TaskList", list.ID, list.Version+1); err != nil {
		t.Fatal("restore personal list", err)
	}
}

func TestTaskReaderNavigationWithoutManagement(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	actor := discussionMember(t, r, admin, "reader@example.com")
	role := fCreate(t, r, admin, "Role", values{"name": "Reader", "key": "reader", "users": []any{values{"id": actor.SubjectID}}})
	if err := r.publishACL(ctx, admin, "Task", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	folder := fCreate(t, r, admin, "TaskFolder", values{"name": "Personal folder"})
	guest := fCreate(t, r, admin, "TaskList", values{"name": "Invited", "private": true, "sharingEnabled": true, "position": 72, "folderId": folder.ID,
		"members": []any{values{"id": actor.SubjectID}}})
	fCreate(t, r, admin, "TaskList", values{"name": "Closed", "private": true, "folderId": folder.ID})
	fCreate(t, r, admin, "TaskList", values{"name": "Restricted", "members": []any{values{"id": admin.SubjectID}}})
	public := fCreate(t, r, admin, "TaskList", values{"name": "Common"})
	h := replayHTTP{recordhttp.Handler{Repository: r.RecordRepository, Snapshot: r.snapshot}, actor}
	status, body, err := h.execute(t, "POST", "/records/TaskList/query", `{"limit":200,"fields":["name","private","position","folder","icon","color"],"relatedFields":["folder.position"]}`, "")
	if err != nil || status != 200 || !strings.Contains(body, guest.ID) || !strings.Contains(body, public.ID) ||
		strings.Contains(body, "Closed") || strings.Contains(body, "Restricted") || strings.Contains(body, folder.ID) || strings.Contains(body, "Personal folder") {
		t.Fatal(status, body, err)
	}
	row, err := r.Get(ctx, actor, "TaskList", guest.ID)
	if err != nil || row.Values["private"] != true || row.Values["members"] != nil || row.Values["position"] != nil || row.Values["sharingEnabled"] != nil {
		t.Fatal("guest settings", row.Values, err)
	}
	for _, list := range []records.Row{guest, public} {
		_, err := r.Update(ctx, actor, "TaskList", list.ID, records.Change{Version: list.Version, Values: values{"name": "Changed"}})
		if !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) {
			t.Fatal("changed a list without management", err)
		}
	}
}

func TestTaskBookerWithoutBoardManagement(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	actor := discussionMember(t, r, admin, "booker@example.com")
	role := fCreate(t, r, admin, "Role", values{"name": "Booker", "key": "booker", "users": []any{values{"id": actor.SubjectID}}})
	for _, object := range []string{"Task", "PlanningResource", "ResourceSection", "Booking", "Occupancy"} {
		policy := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}
		if object == "Booking" || object == "Occupancy" {
			for _, action := range []string{"create", "update", "relate", "delete"} {
				policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"})
			}
		}
		if err := r.publishACL(ctx, admin, object, policy); err != nil {
			t.Fatal(err)
		}
	}
	room := fCreate(t, r, admin, "PlanningResource", values{"name": "Room", "capacity": 1, "kind": "place", "timeZone": "UTC"})
	board := fCreate(t, r, admin, "TaskBoard", values{"name": "Visits", "resources": []any{values{"id": room.ID}}})
	task := fCreate(t, r, admin, "Task", values{"name": "Visit", "boardId": board.ID,
		"start": "2026-03-02T10:00:00Z", "end": "2026-03-02T11:00:00Z", "duration": 3600})
	h := replayHTTP{recordhttp.Handler{Repository: r.RecordRepository, Snapshot: r.snapshot}, actor}
	status, body, err := h.execute(t, "POST", "/planning/backlog", "{}", "")
	if err != nil || status != 200 || !strings.Contains(body, task.ID) || !strings.Contains(body, board.ID) {
		t.Fatal("missing task in booking backlog", status, body, err)
	}
	if _, err := r.Update(ctx, actor, "TaskBoard", board.ID, records.Change{Version: board.Version, Values: values{"name": "Changed"}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("changed a board without management", err)
	}
	cmd := reservationFixture(room)
	cmd.TaskID, cmd.TaskVersion = task.ID, task.Version
	raw, err := json.Marshal(cmd)
	if err != nil {
		t.Fatal(err)
	}
	// Booking cannot silently grant permission to write a task schedule.
	if _, _, err := h.execute(t, "POST", "/planning/reservations/create", string(raw), "readonly"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("reserved without task schedule rights", err)
	}
	if err := r.publishACL(ctx, admin, "Task", records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all"},
		{RoleID: role.ID, Action: "update", Scope: "all", Fields: []string{"start", "end", "duration"}},
	}}); err != nil {
		t.Fatal(err)
	}
	status, _, err = h.execute(t, "POST", "/planning/reservations/create", string(raw), "booking")
	if status != 201 || err != nil {
		t.Fatal("reservation failed", status, err)
	}
	// An ordinary read from another role must retain its restrictions.
	limited := fCreate(t, r, admin, "Role", values{"name": "Limited", "key": "limited", "users": []any{values{"id": actor.SubjectID}}})
	if err := r.publishACL(ctx, admin, "TaskBoard", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: limited.ID, Action: "read", Scope: "all", Fields: []string{"name"}}}}); err != nil {
		t.Fatal(err)
	}
	if limitedBoard, err := r.Get(ctx, actor, "TaskBoard", board.ID); err != nil || limitedBoard.Values["name"] != "Visits" || limitedBoard.Values["resources"] != nil {
		t.Fatal("board restriction bypassed", limitedBoard.Values, err)
	}
}

func TestSharedListManagementDoesNotRequireBoardManagement(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	employee := discussionMember(t, repo, admin, "employee@example.com")
	role := fCreate(t, repo, admin, "Role", values{"name": "Employee", "key": "employee", "users": []any{values{"id": employee.SubjectID}}})
	var policy records.ObjectACL
	for _, action := range []string{"read", "create", "update", "delete", "relate"} {
		policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"})
	}
	if err := repo.publishACL(ctx, admin, "TaskList", policy); err != nil {
		t.Fatal(err)
	}
	list := fCreate(t, repo, employee, "TaskList", values{"name": "Common"})
	for object, size := range map[string]int{"TaskBoard": 1, "TaskStage": 4} {
		rows, err := repo.List(ctx, admin, object, records.ListOptions{Limit: 10})
		if err != nil || len(rows) != size {
			t.Fatalf("missing %s defaults: %v, %v", object, rows, err)
		}
		if _, err := repo.Get(ctx, employee, object, rows[0].ID); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("acquired access to hidden "+object, err)
		}
	}
	if err := repo.Delete(ctx, employee, "TaskList", list.ID, list.Version); err != nil {
		t.Fatal("archive shared list", err)
	}
}
