package postgres

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestTaskListBoardLifetime(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	type data = map[string]any
	add := func(object string, values data) records.Row {
		t.Helper()
		return fCreate(t, r, p, object, values)
	}
	list := add("TaskList", data{"name": "Release"})
	boards, err := r.List(ctx, p, "TaskBoard", records.ListOptions{Limit: 10})
	if err != nil || len(boards) != 1 || boards[0].Values["name"] != defaultTaskBoardName || boards[0].Values["listId"] != list.ID {
		t.Fatal("missing initial board", boards, err)
	}
	stages, err := r.List(ctx, p, "TaskStage", records.ListOptions{Limit: 10})
	if err != nil || len(stages) != 4 {
		t.Fatal("missing initial columns", stages, err)
	}
	for _, stage := range stages {
		position, ok := stage.Values["position"].(int64)
		if !ok || position < 0 || position >= 4 || stage.Values["boardId"] != boards[0].ID || stage.Values["name"] != initialTaskStages[position].Name || stage.Values["outcome"] != initialTaskStages[position].Outcome {
			t.Fatal("wrong initial column", stage)
		}
	}
	if _, err := r.Update(ctx, p, "TaskStage", stages[0].ID, records.Change{Version: stages[0].Version, Values: data{"name": "Renamed"}}); err != nil {
		t.Fatal("cannot edit an initial column", err)
	}
	main, err := r.Update(ctx, p, "TaskBoard", boards[0].ID, records.Change{Version: boards[0].Version, Values: data{"name": "Mix"}})
	if err != nil || main.Values["name"] != "Mix" {
		t.Fatal("rename", main, err)
	}
	canDelete := func(id string) bool {
		t.Helper()
		rights, err := r.Capabilities(ctx, p, "TaskBoard", []string{id}, false)
		if err != nil || len(rights.Items) != 1 {
			t.Fatal(rights, err)
		}
		return slices.Contains(rights.Items[0].Actions, "delete")
	}
	if canDelete(main.ID) {
		t.Fatal("last board advertised as removable")
	}
	if err := r.Delete(ctx, p, "TaskBoard", main.ID, main.Version); !errors.Is(err, records.ErrConflict) {
		t.Fatal("removed last board", err)
	}
	foreign := add("TaskBoard", data{"name": "Standalone"})
	if _, err := r.Merge(ctx, p, "TaskBoard", records.MergeCommand{Source: mergeID(main), Target: mergeID(foreign), Confirm: true}); !errors.Is(err, records.ErrConflict) {
		t.Fatal("merged away last board", err)
	}
	second := add("TaskBoard", data{"name": "Master", "listId": list.ID})
	schema, err := r.RecordSchema(ctx, p, "TaskBoard")
	if err != nil || schema.Fields["list"].Type != "relation" || schema.Fields["crmObject"].Type != "short_text" {
		t.Fatal("board owner fields unavailable", schema.Fields["list"], schema.Fields["crmObject"], err)
	}
	filter := json.RawMessage(`{"field":"list","op":"has","value":"` + list.ID + `"}`)
	owned, err := r.Query(ctx, p, "TaskBoard", records.Query{Limit: 10, Filter: filter})
	if err != nil || len(owned.Items) != 2 || owned.NextCursor != "" {
		t.Fatal("list board filter", owned, err)
	}
	for _, row := range owned.Items {
		if row.Values["listId"] != list.ID || row.ID != main.ID && row.ID != second.ID {
			t.Fatal("unexpected board in list", row)
		}
	}
	if !canDelete(main.ID) || !canDelete(second.ID) {
		t.Fatal("both boards should be removable individually")
	}
	if _, err := r.ApplyBatch(ctx, p, "TaskBoard", records.BatchCommand{Action: "delete", Mode: "atomic", Items: []records.VersionedID{{ID: main.ID, Version: main.Version}, {ID: second.ID, Version: second.Version}}}); !errors.Is(err, records.ErrConflict) {
		t.Fatal("removed all boards in a batch", err)
	}
	if _, err := r.Update(ctx, p, "TaskBoard", second.ID, records.Change{Version: second.Version, Values: data{"listId": nil}}); err == nil {
		t.Fatal("detached a board from its owner")
	}
	column := add("TaskStage", data{"name": "Accepted", "boardId": main.ID, "outcome": "completed"})
	done := add("Task", data{"name": "Intro", "listId": list.ID, "boardId": main.ID, "stageId": column.ID})
	other := add("Task", data{"name": "Verse", "listId": list.ID, "boardId": second.ID})
	if other.Values["stageId"] == nil || other.Values["status"] != "open" {
		t.Fatal("missing default entry", other)
	}
	if _, err := r.Create(ctx, p, "Task", records.Change{Values: data{"name": "Wrong", "boardId": second.ID}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("unrelated task accepted", err)
	}
	if err := r.Delete(ctx, p, "TaskBoard", main.ID, main.Version); err != nil {
		t.Fatal(err)
	}
	if _, err := r.GetTrash(ctx, p, "TaskStage", column.ID); err != nil {
		t.Fatal("orphaned column", err)
	}
	page, err := r.TaskWorkspace(ctx, p, tasks.Query{Scope: "list", ID: list.ID, BoardID: "none"})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != done.ID || page.Items[0].Values["stageId"] != nil || page.Items[0].Values["status"] != "completed" || page.Items[0].Values["completedAt"] != done.Values["completedAt"] {
		t.Fatal("wrong backlog", page, err)
	}
	row, err := r.Get(ctx, p, "Task", other.ID)
	if err != nil || row.Values["boardId"] != second.ID || canDelete(second.ID) {
		t.Fatal("surviving board", row, err)
	}
	if _, err := r.Restore(ctx, p, "TaskBoard", main.ID, main.Version+1); err != nil {
		t.Fatal("restore", err)
	}
	if _, err := r.Get(ctx, p, "TaskStage", column.ID); err != nil {
		t.Fatal("column restore", err)
	}
	back, err := r.Get(ctx, p, "Task", done.ID)
	if err != nil || back.Values["boardId"] != nil {
		t.Fatal("restore reassigned the task", back, err)
	}
}

func TestTaskListBoardProtectionAndConcurrency(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	type data = map[string]any
	add := func(object string, values data) records.Row {
		t.Helper()
		return fCreate(t, r.RecordRepository, admin, object, values)
	}
	reader := discussionMember(t, r, admin, "reviewer@example.com")
	role := add("Role", data{"name": "Reviewer", "key": "reviewer", "users": []any{data{"id": reader.SubjectID}}})
	for _, object := range []string{"TaskList", "TaskBoard", "TaskStage"} {
		acl := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "delete", Scope: "all"}}}
		if err := r.publishACL(ctx, admin, object, acl); err != nil {
			t.Fatal(err)
		}
	}
	list := add("TaskList", data{"name": "Private", "private": true})
	rows, err := r.List(ctx, admin, "TaskBoard", records.ListOptions{Limit: 10})
	if err != nil || len(rows) != 1 {
		t.Fatal("initial board", rows, err)
	}
	first := rows[0]
	second := add("TaskBoard", data{"listId": list.ID, "name": "Other"})
	add("TaskStage", data{"boardId": first.ID, "name": "Working"})
	for _, object := range []string{"TaskBoard", "TaskStage"} {
		rows, err := r.List(ctx, reader, object, records.ListOptions{Limit: 10})
		if err != nil || len(rows) != 0 {
			t.Fatal("exposed private records", rows, err)
		}
	}
	results := make(chan error, 2)
	for _, board := range []records.Row{first, second} {
		go func() { results <- r.Delete(ctx, admin, "TaskBoard", board.ID, board.Version) }()
	}
	a, b := <-results, <-results
	if a != nil {
		a, b = b, a
	}
	if a != nil || !errors.Is(b, records.ErrConflict) {
		t.Fatal("expected one deletion", a, b)
	}
	active, err := r.List(ctx, admin, "TaskBoard", records.ListOptions{Limit: 10})
	if err != nil || len(active) != 1 {
		t.Fatal("expected one surviving board", active, err)
	}
	if err := r.Delete(ctx, admin, "TaskList", list.ID, list.Version); err != nil {
		t.Fatal("delete list", err)
	}
	if _, err := r.GetTrash(ctx, admin, "TaskBoard", active[0].ID); err != nil {
		t.Fatal("orphan board", err)
	}
	if _, err := r.Restore(ctx, admin, "TaskList", list.ID, list.Version+1); err != nil {
		t.Fatal("restore list", err)
	}
	active, err = r.List(ctx, admin, "TaskBoard", records.ListOptions{Limit: 10})
	if err != nil || len(active) != 1 {
		t.Fatal("duplicate after list restore", active, err)
	}
	public := add("TaskList", data{"name": "Shared"})
	linked := add("TaskBoard", data{"name": "Restricted task", "listId": public.ID})
	task := add("Task", data{"name": "No update permission", "listId": public.ID, "boardId": linked.ID})
	if err := r.Delete(ctx, reader, "TaskBoard", linked.ID, linked.Version); !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) {
		t.Fatal("missing task permissions allowed removing the board", err)
	}
	unchanged, err := r.Get(ctx, admin, "Task", task.ID)
	if err != nil || unchanged.Values["boardId"] != linked.ID || unchanged.Version != task.Version {
		t.Fatal("board deletion partially persisted", unchanged, err)
	}
}

func TestTaskListBoardLegacyAndCRM(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, pipelineFiles(scheduledDeal))
	type data = map[string]any
	add := func(object string, values data) records.Row {
		t.Helper()
		return fCreate(t, r, p, object, values)
	}
	legacy := add("TaskBoard", data{"name": "Legacy"})
	list := add("TaskList", data{"name": "List", "boardId": legacy.ID})
	add("Task", data{"name": "Backlog", "listId": list.ID})
	if err := r.Delete(ctx, p, "TaskBoard", legacy.ID, legacy.Version); !errors.Is(err, records.ErrConflict) {
		t.Fatal("deleted last legacy board", err)
	}
	second := add("TaskBoard", data{"name": "Second", "listId": list.ID})
	add("Task", data{"name": "Track", "boardId": second.ID, "listId": list.ID})
	if err := r.Delete(ctx, p, "TaskBoard", legacy.ID, legacy.Version); err != nil {
		t.Fatal("cannot delete legacy board", err)
	}
	for _, v := range []data{{"name": "Wrong", "crmObject": "Task"}, {"name": "Invalid", "crmObject": "Deal", "listId": list.ID}} {
		if _, err := r.Create(ctx, p, "TaskBoard", records.Change{Values: v}); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("invalid owner", v, err)
		}
	}
	board := add("TaskBoard", data{"name": "Bookings", "crmObject": "Deal"})
	filter := json.RawMessage(`{"field":"crmObject","op":"eq","value":"Deal"}`)
	owned, err := r.Query(ctx, p, "TaskBoard", records.Query{Limit: 10, Filter: filter})
	if err != nil || len(owned.Items) == 0 || owned.NextCursor != "" || !slices.ContainsFunc(owned.Items, func(row records.Row) bool { return row.ID == board.ID }) {
		t.Fatal("CRM board filter", owned, err)
	}
	for _, row := range owned.Items {
		if row.Values["crmObject"] != "Deal" {
			t.Fatal("unexpected board in CRM", row)
		}
	}
	if _, err := r.Create(ctx, p, "Task", records.Change{Values: data{"name": "Orphan", "boardId": board.ID}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("board assigned an unrelated task to CRM", err)
	}
	deal := add("Deal", data{"name": "Recording"})
	roots, err := r.TaskWorkspace(ctx, p, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(roots.Items) != 1 {
		t.Fatal(roots, err)
	}
	add("Task", data{"name": "Artwork", "parentTaskId": roots.Items[0].ID, "boardId": board.ID})
}

func TestTaskListBoardCreationPermissions(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	type data = map[string]any
	user := discussionMember(t, r, admin, "planner@example.com")
	role := fCreate(t, r.RecordRepository, admin, "Role", data{"name": "Planner", "key": "planner", "users": []any{data{"id": user.SubjectID}}})
	var policy records.ObjectACL
	for _, action := range []string{"read", "create", "relate"} {
		policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"})
	}
	for _, object := range []string{"TaskList", "TaskBoard", "TaskStage"} {
		if err := r.publishACL(ctx, admin, object, policy); err != nil {
			t.Fatal(err)
		}
		_, err := r.Create(ctx, user, "TaskList", records.Change{Values: data{"name": "My list"}})
		if object == "TaskStage" {
			if err != nil {
				t.Fatal("failed with all required grants", err)
			}
			break
		}
		if !errors.Is(err, records.ErrForbidden) {
			t.Fatal("missing permission after granting", object, err)
		}
		for _, object := range []string{"TaskList", "TaskBoard", "TaskStage"} {
			if rows, err := r.List(ctx, admin, object, records.ListOptions{Limit: 1}); err != nil || len(rows) != 0 {
				t.Fatal("partially created objects", object, rows, err)
			}
		}
	}
}
