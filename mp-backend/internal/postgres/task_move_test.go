package postgres

import (
	"errors"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestTaskMoveRequiresBoardForDescendant(t *testing.T) {
	ctx := t.Context()
	r, _, admin := recordFixture(t, nil)
	type values = map[string]any
	add := func(object string, fields values) records.Row {
		t.Helper()
		return fCreate(t, r, admin, object, fields)
	}
	source := add("TaskList", values{"name": "Album"})
	target := add("TaskList", values{"name": "Release"})
	board := add("TaskBoard", values{"name": "Recording", "listId": source.ID})
	typ := add("TaskType", values{"name": "Session", "boardId": board.ID})
	parent := add("Task", values{"name": "Track", "listId": source.ID})
	child := add("Task", values{"name": "Vocals", "listId": source.ID, "boardId": board.ID,
		"taskTypeId": typ.ID, "parentTaskId": parent.ID})
	parent, err := r.Get(ctx, admin, "Task", parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	edits := []tasks.Edit{
		{ID: parent.ID, Version: parent.Version, Values: values{"listId": target.ID}},
		{ID: child.ID, Version: child.Version, Values: values{"listId": target.ID, "boardId": nil}},
	}
	for _, preview := range []bool{true, false} {
		_, err := r.TaskPlan(ctx, admin, edits, preview)
		var issue *records.FieldError
		if !errors.As(err, &issue) || issue.Code != "task_destination" {
			t.Fatalf("missing required board, preview=%t: %v", preview, err)
		}
		for _, row := range []records.Row{parent, child} {
			current, err := r.Get(ctx, admin, "Task", row.ID)
			if err != nil || current.Version != row.Version || current.Values["listId"] != source.ID ||
				current.Values["boardId"] != row.Values["boardId"] || current.Values["parentTaskId"] != row.Values["parentTaskId"] {
				t.Fatal("partial move", current, err)
			}
		}
	}
}

func TestTaskMoveKeepsCompatibleStatus(t *testing.T) {
	ctx := t.Context()
	r, _, admin := recordFixture(t, nil)
	type values = map[string]any
	add := func(object string, fields values) records.Row {
		t.Helper()
		return fCreate(t, r, admin, object, fields)
	}
	list := add("TaskList", values{"name": "Album"})
	board := add("TaskBoard", values{"name": "Recording", "listId": list.ID, "wipLimit": 1})
	stage := add("TaskStage", values{"name": "Tracking", "boardId": board.ID, "outcome": "open"})
	task := add("Task", values{"name": "Vocals", "status": "in_progress"})
	edits := []tasks.Edit{{ID: task.ID, Version: task.Version, Values: values{"listId": list.ID, "boardId": board.ID, "stageId": stage.ID}}}
	for _, preview := range []bool{true, false} {
		page, err := r.TaskPlan(ctx, admin, edits, preview)
		if err != nil || len(page.Items) != 1 || page.Items[0].Values["status"] != "in_progress" ||
			page.Items[0].Values["stageId"] != stage.ID {
			t.Fatal("move reset the work in progress", page, err)
		}
	}
	other := add("Task", values{"name": "Guitar", "status": "in_progress"})
	_, err := r.Update(ctx, admin, "Task", other.ID, records.Change{Version: other.Version, Values: values{
		"listId": list.ID, "boardId": board.ID,
	}})
	var issue *records.FieldError
	if !errors.As(err, &issue) || issue.Code != "task_wip" {
		t.Fatal("implicit stage bypassed the limit", err)
	}
}

func TestTaskMoveRechecksInheritedCRMBoards(t *testing.T) {
	ctx := t.Context()
	r, _, admin := recordFixture(t, pipelineFiles(`{"settings":{"tasksEnabled":true}}`))
	type values = map[string]any
	add := func(object string, fields values) records.Row {
		t.Helper()
		return fCreate(t, r, admin, object, fields)
	}
	deal := add("Deal", values{"name": "Album"})
	roots, err := r.TaskWorkspace(ctx, admin, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(roots.Items) != 1 {
		t.Fatal(roots, err)
	}
	board := add("TaskBoard", values{"name": "Recording", "crmObject": "Deal"})
	branch := add("Task", values{"name": "Track", "parentTaskId": roots.Items[0].ID})
	leaf := add("Task", values{"name": "Vocals", "parentTaskId": branch.ID, "boardId": board.ID})
	branch, err = r.Get(ctx, admin, "Task", branch.ID)
	if err != nil {
		t.Fatal(err)
	}
	edits := []tasks.Edit{{ID: branch.ID, Version: branch.Version, Values: values{"parentTaskId": nil}}}
	for _, preview := range []bool{true, false} {
		if _, err := r.TaskPlan(ctx, admin, edits, preview); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("orphaned descendant on CRM board", preview, err)
		}
	}
	edits = append(edits, tasks.Edit{ID: leaf.ID, Version: leaf.Version, Values: values{"boardId": nil}})
	if _, err := r.TaskPlan(ctx, admin, edits, false); err != nil {
		t.Fatal("explicitly leaving CRM board", err)
	}
	for _, row := range []records.Row{branch, leaf} {
		links, err := r.TaskContexts(ctx, admin, row.ID, 0)
		if err != nil || len(links.Items) != 0 {
			t.Fatal("implicit CRM link", links, err)
		}
	}
}

func TestTaskMoveRetainsBranchBookingAndRejectsStalePreview(t *testing.T) {
	ctx := t.Context()
	r, _, admin := recordFixture(t, nil)
	type values = map[string]any
	add := func(object string, fields values) records.Row {
		t.Helper()
		return fCreate(t, r, admin, object, fields)
	}
	read := func(row records.Row) records.Row {
		t.Helper()
		current, err := r.Get(ctx, admin, "Task", row.ID)
		if err != nil {
			t.Fatal(err)
		}
		return current
	}
	source := add("TaskList", values{"name": "Album"})
	target := add("TaskList", values{"name": "Release"})
	room := add("PlanningResource", values{"name": "Room", "kind": "place", "capacity": 1, "timeZone": "UTC"})
	resources := []any{values{"id": room.ID}}
	from := add("TaskBoard", values{"name": "Recording", "listId": source.ID, "resources": resources})
	to := add("TaskBoard", values{"name": "Studio", "listId": target.ID, "resources": resources})
	parent := add("Task", values{"name": "Project", "listId": source.ID})
	branch := add("Task", values{"name": "Track", "listId": source.ID, "parentTaskId": parent.ID})
	child := add("Task", values{"name": "Mix", "listId": source.ID, "parentTaskId": branch.ID})
	leaf := add("Task", values{"name": "Vocals", "listId": source.ID, "boardId": from.ID, "parentTaskId": child.ID})
	cmd := reservationFixture(room)
	cmd.TaskID, cmd.TaskVersion = leaf.ID, leaf.Version
	booking, err := r.Reserve(ctx, admin, cmd)
	if err != nil {
		t.Fatal(err)
	}
	branch, child, leaf = read(branch), read(child), read(leaf)
	edits := []tasks.Edit{
		{ID: branch.ID, Version: branch.Version, Values: values{"listId": target.ID, "parentTaskId": nil}},
		{ID: child.ID, Version: child.Version, Values: values{"listId": target.ID}},
		{ID: leaf.ID, Version: leaf.Version, Values: values{"listId": target.ID, "boardId": nil}},
	}
	for _, preview := range []bool{true, false} {
		if _, err := r.TaskPlan(ctx, admin, edits, preview); !errors.Is(err, records.ErrConflict) {
			t.Fatal("moved a booked descendant off the board", preview, err)
		}
	}
	edits[2].Values["boardId"] = to.ID
	if _, err := r.TaskPlan(ctx, admin, edits, true); err != nil {
		t.Fatal("compatible board", err)
	}
	leaf, err = r.Update(ctx, admin, "Task", leaf.ID, records.Change{Version: leaf.Version, Values: values{"name": "Backing vocals"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.TaskPlan(ctx, admin, edits, false); !errors.Is(err, records.ErrConflict) {
		t.Fatal("stale descendant", err)
	}
	for _, row := range []records.Row{branch, child, leaf} {
		if got := read(row); got.Version != row.Version || got.Values["listId"] != source.ID ||
			got.Values["parentTaskId"] != row.Values["parentTaskId"] || got.Values["boardId"] != row.Values["boardId"] {
			t.Fatal("partial change", got)
		}
	}
	edits[2].Version = leaf.Version
	if _, err := r.TaskPlan(ctx, admin, edits, false); err != nil {
		t.Fatal(err)
	}
	for i, row := range []records.Row{branch, child, leaf} {
		got := read(row)
		if got.Values["listId"] != target.ID || got.Values["parentTaskId"] != []any{nil, branch.ID, child.ID}[i] ||
			got.Values["boardId"] != edits[i].Values["boardId"] || got.Values["start"] != row.Values["start"] ||
			got.Values["end"] != row.Values["end"] || got.Values["name"] != row.Values["name"] {
			t.Fatal("wrong placement", got)
		}
	}
	kept, err := r.TaskAssignments(ctx, admin, leaf.ID)
	if err != nil || len(kept.Items) != 1 || kept.Items[0].ID != booking.ID || kept.Items[0].Version != booking.Version {
		t.Fatal("changed booking", kept, err)
	}
}

func TestTaskMoveRechecksListAccessAndAssignments(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	add := func(object string, fields values) records.Row {
		t.Helper()
		return fCreate(t, r, admin, object, fields)
	}
	editor := discussionMember(t, r, admin, "editor@example.com")
	worker := discussionMember(t, r, admin, "worker@example.com")
	users := []any{values{"id": editor.SubjectID}, values{"id": worker.SubjectID}}
	role := add("Role", values{"name": "Planner", "key": "planner", "users": users})
	grant := func(action string) records.RoleGrant {
		return records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"}
	}
	if err := r.publishACL(ctx, admin, "Task", records.ObjectACL{Grants: []records.RoleGrant{
		grant("read"), grant("update"), grant("relate"),
	}}); err != nil {
		t.Fatal(err)
	}
	if err := r.publishACL(ctx, admin, "TaskList", records.ObjectACL{Grants: []records.RoleGrant{grant("read")}}); err != nil {
		t.Fatal(err)
	}
	target := add("TaskList", values{"name": "Restricted", "private": true, "members": users})
	parent := add("Task", values{"name": "Track"})
	child := add("Task", values{"name": "Vocals", "parentTaskId": parent.ID, "assigneeId": worker.SubjectID})
	parent, err := r.Get(ctx, admin, "Task", parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	edits := []tasks.Edit{
		{ID: parent.ID, Version: parent.Version, Values: values{"listId": target.ID}},
		{ID: child.ID, Version: child.Version, Values: values{"listId": target.ID}},
	}
	if _, err := r.TaskPlan(ctx, editor, edits, true); err != nil {
		t.Fatal("authorized preview", err)
	}
	for i, remaining := range users {
		target, err = r.Update(ctx, admin, "TaskList", target.ID, records.Change{Version: target.Version,
			Values: values{"members": []any{remaining}}})
		if err != nil {
			t.Fatal(err)
		}
		_, err = r.TaskPlan(ctx, editor, edits, false)
		var issue *records.FieldError
		if i == 0 && (!errors.As(err, &issue) || issue.Code != "task_assignment") {
			t.Fatal("ineligible child assignee", err)
		}
		if i == 1 && !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) {
			t.Fatal("revoked destination access", err)
		}
		for _, row := range []records.Row{parent, child} {
			current, err := r.Get(ctx, admin, "Task", row.ID)
			if err != nil || current.Version != row.Version || current.Values["listId"] != nil ||
				current.Values["assigneeId"] != row.Values["assigneeId"] {
				t.Fatal("partial transfer", current, err)
			}
		}
	}
}
