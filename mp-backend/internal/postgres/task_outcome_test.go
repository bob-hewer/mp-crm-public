package postgres

import (
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestTaskOutcomeHint(t *testing.T) {
	ctx := t.Context()
	type values = map[string]any
	repo, _, admin := aclRecordFixture(t, nil)
	create := func(object string, v values) records.Row {
		t.Helper()
		return fCreate(t, repo.RecordRepository, admin, object, v)
	}
	board := create("TaskBoard", values{"name": "Recording", "requireOutcome": true})
	typ := create("TaskType", values{"name": "Review", "requireOutcome": true})
	onBoard := create("Task", values{"name": "Record", "boardId": board.ID})
	typed := create("Task", values{"name": "Listen", "taskTypeId": typ.ID})
	done := create("Task", values{"name": "Edit", "boardId": board.ID, "outcome": "Edited"})
	plain := create("Task", values{"name": "Schedule"})
	wants := map[string]bool{onBoard.ID: true, typed.ID: true, done.ID: false, plain.ID: false}
	for id, want := range wants {
		row, err := repo.Get(ctx, admin, "Task", id)
		if err != nil || row.RuleStates["status"].RequiresOutcome != want {
			t.Fatal("detail", row, err)
		}
	}
	page, err := repo.TaskWorkspace(ctx, admin, tasks.Query{Scope: "all", Fields: []string{"status"}})
	if err != nil || len(page.Items) != len(wants) {
		t.Fatal(page, err)
	}
	for _, row := range page.Items {
		if len(row.Values) != 1 || row.Values["status"] == nil || row.RuleStates["status"].RequiresOutcome != wants[row.ID] {
			t.Fatal("status-only page", row)
		}
	}
	names, err := repo.Query(ctx, admin, "Task", records.Query{Fields: []string{"name"}})
	if err != nil || len(names.Items) != len(wants) {
		t.Fatal(names, err)
	}
	for _, row := range names.Items {
		if _, ok := row.RuleStates["status"]; ok {
			t.Fatal("unexpected state outside projection", row)
		}
	}
	actor := discussionMember(t, repo, admin, "reviewer@example.com")
	role := create("Role", values{"key": "reviewer", "name": "Reviewer", "users": []any{values{"id": actor.SubjectID}}})
	grant := func(object, hidden string) {
		t.Helper()
		read := records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all"}
		if hidden != "" {
			read.FieldAccess = map[string]metadata.AccessLevel{hidden: metadata.AccessNone}
		}
		if err := repo.publishACL(ctx, admin, object, records.ObjectACL{Grants: []records.RoleGrant{read}}); err != nil {
			t.Fatal(err)
		}
	}
	grant("Task", "")
	grant("TaskBoard", "requireOutcome")
	grant("TaskType", "")
	check := func(task records.Row, want bool) {
		t.Helper()
		row, err := repo.Get(ctx, actor, "Task", task.ID)
		if err != nil || row.Values["status"] == nil || row.RuleStates["status"].RequiresOutcome != want {
			t.Fatal("protected state", row, err)
		}
	}
	check(onBoard, false)
	check(typed, true)
	grant("Task", "taskType")
	check(typed, false)
	grant("Task", "outcome")
	check(typed, false)

	s := records.Subscription{Object: "Task", ID: onBoard.ID, Query: &records.Query{Fields: []string{"status"}}}
	live, err := repo.LiveState(ctx, admin, s, "", nil)
	if err != nil || live.Page == nil || len(live.Page.Items) != 1 || !live.Page.Items[0].RuleStates["status"].RequiresOutcome {
		t.Fatal("live detail", live.Page, err)
	}
	s.After, s.Sources = &live.Cursor, live.Sources
	if _, err := repo.Update(ctx, admin, "TaskBoard", board.ID, records.Change{Version: board.Version, Values: values{"requireOutcome": false}}); err != nil {
		t.Fatal(err)
	}
	next, err := repo.LiveState(ctx, admin, s, "", nil)
	if err != nil || next.Page == nil || len(next.Page.Items) != 1 || next.Page.Items[0].RuleStates["status"].RequiresOutcome {
		t.Fatal("board refresh", next.Page, err)
	}
}
