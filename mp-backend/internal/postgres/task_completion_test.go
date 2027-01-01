package postgres

import (
	"errors"
	"slices"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestTaskCompletionBlockers(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	worker := discussionMember(t, r, admin, "worker@example.com")
	role := fCreate(t, r, admin, "Role", values{"key": "worker", "name": "Worker", "users": []any{values{"id": worker.SubjectID}}})
	acl := records.ObjectACL{OwnerField: "assignee", Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "own"},
		{RoleID: role.ID, Action: "update", Scope: "own"},
	}}
	if err := r.publishACL(ctx, admin, "Task", acl); err != nil {
		t.Fatal(err)
	}
	create := func(v values) records.Row {
		t.Helper()
		return fCreate(t, r, admin, "Task", v)
	}
	visible := create(values{"name": "Design", "assigneeId": worker.SubjectID})
	hidden := create(values{"name": "Budget"})
	parent := create(values{"name": "Publish", "assigneeId": worker.SubjectID,
		"predecessors": []any{values{"id": visible.ID}, values{"id": hidden.ID}}})
	create(values{"name": "Private notes", "parentTaskId": parent.ID})
	for _, status := range []string{"completed", "cancelled"} {
		create(values{"name": status, "status": status, "parentTaskId": parent.ID, "assigneeId": worker.SubjectID})
	}
	first := create(values{"name": "Proofread", "parentTaskId": parent.ID, "assigneeId": worker.SubjectID, "position": 1})
	second := create(values{"name": "Print", "parentTaskId": parent.ID, "assigneeId": worker.SubjectID, "position": 2, "status": "in_progress"})
	check := func(scope string, want ...string) {
		t.Helper()
		q := tasks.Query{Scope: scope, ID: parent.ID, Fields: []string{"name"}, Limit: 1, IncludeTotal: true}
		var got []string
		for i := range want {
			q.Offset = i
			page, err := r.TaskWorkspace(ctx, worker, q)
			if err != nil || page.Total == nil || *page.Total != int64(len(want)) ||
				len(page.Items) != 1 || (page.NextOffset != nil) != (i+1 < len(want)) {
				t.Fatal(scope, page, err)
			}
			got = append(got, page.Items[0].ID)
		}
		slices.Sort(got)
		slices.Sort(want)
		if !slices.Equal(got, want) {
			t.Fatal(scope, got, want)
		}
	}
	check("openChildren", first.ID, second.ID)
	check("openPredecessors", visible.ID)
}

func TestTaskCompletionPrivateChild(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	worker := discussionMember(t, r, admin, "writer@example.com")
	role := fCreate(t, r, admin, "Role", values{"key": "writer", "name": "Writer", "users": []any{values{"id": worker.SubjectID}}})
	acl := records.ObjectACL{OwnerField: "assignee", Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "own"},
		{RoleID: role.ID, Action: "update", Scope: "own"},
	}}
	if err := r.publishACL(ctx, admin, "Task", acl); err != nil {
		t.Fatal(err)
	}
	parent := fCreate(t, r, admin, "Task", values{"name": "Report", "assigneeId": worker.SubjectID})
	child := fCreate(t, r, admin, "Task", values{"name": "Confidential", "parentTaskId": parent.ID})
	parent, err := r.Get(ctx, worker, "Task", parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	query := tasks.Query{Scope: "openChildren", ID: parent.ID, IncludeTotal: true}
	page, err := r.TaskWorkspace(ctx, worker, query)
	if err != nil || page.Total == nil || *page.Total != 0 || len(page.Items) != 0 {
		t.Fatal("private child is not a navigation target", page, err)
	}
	for _, status := range []string{"completed", "cancelled"} {
		change := []tasks.Edit{{ID: parent.ID, Version: parent.Version, Values: values{"status": status}}}
		for _, preview := range []bool{true, false} {
			_, err := r.TaskPlan(ctx, worker, change, preview)
			issues := records.ValidationIssues(err)
			if len(issues) != 1 || issues[0].Code != "task_parent" || issues[0].ID != "" || len(issues[0].Params) != 0 || len(issues[0].CausedBy) != 0 {
				t.Fatal("expected only the reason for blocking the transition", status, preview, issues, err)
			}
		}
	}
	// Even access to both tasks is insufficient when the relationship is hidden.
	acl.Grants[0].Scope = "all"
	acl.Grants[0].FieldAccess = map[string]metadata.AccessLevel{"subtasks": metadata.AccessNone}
	if err := r.publishACL(ctx, admin, "Task", acl); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Get(ctx, worker, "Task", child.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := r.TaskWorkspace(ctx, worker, query); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("protected subtask link", err)
	}
}

func TestTaskCompletionTransitions(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	create := func(object string, v values) records.Row {
		t.Helper()
		return fCreate(t, r, admin, object, v)
	}
	board := create("TaskBoard", values{"name": "Proofs", "requireOutcome": true})
	stage := func(name, outcome string) string {
		t.Helper()
		return create("TaskStage", values{"boardId": board.ID, "name": name, "outcome": outcome}).ID
	}
	start := stage("In review", "open")
	first := stage("Approved", "completed")
	second := stage("Approved with changes", "completed")
	cancel := stage("Cancelled", "cancelled")
	reject := stage("Rejected", "cancelled")
	previous := create("Task", values{"name": "Layout"})
	parent := create("Task", values{"name": "Print", "boardId": board.ID, "stageId": start,
		"predecessors": []any{values{"id": previous.ID}}})
	child := create("Task", values{"name": "Export", "parentTaskId": parent.ID})
	check := func(v values, code string) {
		t.Helper()
		current, err := r.Get(ctx, admin, "Task", parent.ID)
		if err != nil || current.Values["stageId"] != start || current.Values["status"] != "open" {
			t.Fatal("preview persisted", current, err)
		}
		change := []tasks.Edit{{ID: parent.ID, Version: current.Version, Values: v}}
		page, err := r.TaskPlan(ctx, admin, change, true)
		if code == "" {
			if err != nil || len(page.Items) != 1 {
				t.Fatal(v, page, err)
			}
		} else if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != code {
			t.Fatal(v, code, issues, err)
		}
	}
	closeTask := func(task records.Row, status string) {
		t.Helper()
		current, err := r.Get(ctx, admin, "Task", task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := r.Update(ctx, admin, "Task", task.ID, records.Change{Version: current.Version, Values: values{"status": status}}); err != nil {
			t.Fatal(err)
		}
	}
	check(values{"stageId": cancel, "status": "completed"}, "task_stage")
	for _, target := range []string{first, second, cancel, reject} {
		check(values{"stageId": target}, "task_parent")
	}
	closeTask(child, "cancelled")
	for _, target := range []string{cancel, reject} {
		check(values{"stageId": target}, "")
	}
	check(values{"stageId": first}, "task_dependency")
	closeTask(previous, "completed")
	check(values{"stageId": second}, "task_outcome")
	check(values{"stageId": second, "outcome": "Ready"}, "")
}

func TestTaskPredecessorTransitions(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	for _, resolution := range []string{"completed", "cancelled"} {
		previous := fCreate(t, r, admin, "Task", values{"name": "Review"})
		next := fCreate(t, r, admin, "Task", values{"name": "Publish",
			"predecessors": []any{values{"id": previous.ID}}})
		for _, status := range []string{"in_progress", "completed"} {
			change := []tasks.Edit{{ID: next.ID, Version: next.Version, Values: values{"status": status}}}
			for _, preview := range []bool{true, false} {
				_, err := r.TaskPlan(ctx, admin, change, preview)
				if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != "task_dependency" {
					t.Fatal(status, preview, err)
				}
			}
		}
		// Creating the inverse relation advances the predecessor's version.
		previous, err := r.Get(ctx, admin, "Task", previous.ID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := r.Update(ctx, admin, "Task", previous.ID, records.Change{Version: previous.Version, Values: values{"status": resolution}}); err != nil {
			t.Fatal(err)
		}
		for _, status := range []string{"in_progress", "completed"} {
			page, err := r.TaskPlan(ctx, admin, []tasks.Edit{{ID: next.ID, Version: next.Version, Values: values{"status": status}}}, false)
			if err != nil || len(page.Items) != 1 || page.Items[0].Values["status"] != status {
				t.Fatal(resolution, status, page, err)
			}
			next = page.Items[0]
		}
	}
}

func TestTaskTreeSectionsAcrossPages(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	worker := discussionMember(t, r, admin, "worker@example.com")
	role := fCreate(t, r, admin, "Role", values{"key": "worker", "name": "Worker", "users": []any{values{"id": worker.SubjectID}}})
	acl := records.ObjectACL{OwnerField: "assignee", Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "own"}}}
	if err := r.publishACL(ctx, admin, "Task", acl); err != nil {
		t.Fatal(err)
	}
	root := fCreate(t, r, admin, "Task", values{"name": "Private", "position": 3})
	child := fCreate(t, r, admin, "Task", values{"name": "Draft", "assigneeId": worker.SubjectID, "position": 2,
		"parentTaskId": root.ID, "status": "cancelled"})
	leaf := fCreate(t, r, admin, "Task", values{"name": "Draft proof", "assigneeId": worker.SubjectID, "position": 1,
		"parentTaskId": child.ID, "status": "completed"})
	q := tasks.Query{Scope: "all", Limit: 1, TreeSections: true, Fields: []string{"status", "parentTask"}}
	check := func(page tasks.Page, err error, closed bool) {
		t.Helper()
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != leaf.ID || len(page.TreeSections) != 1 ||
			page.TreeSections[leaf.ID] != closed || page.NextOffset == nil || *page.NextOffset != 1 {
			t.Fatal(page, err)
		}
	}
	page, err := r.TaskWorkspace(ctx, admin, q)
	check(page, err, false)
	// Without global position access the two assigned tasks are ordered by ID.
	for offset := range 2 {
		q.Offset = offset
		page, err = r.TaskWorkspace(ctx, worker, q)
		if err != nil || len(page.Items) != 1 {
			t.Fatal(page, err)
		}
		if page.Items[0].ID == leaf.ID {
			if !page.TreeSections[leaf.ID] || len(page.TreeSections) != 1 {
				t.Fatal("hidden root changed the child's section", page)
			}
		} else if page.Items[0].ID != child.ID || len(page.TreeSections) != 0 ||
			page.Items[0].Values["parentTaskName"] != nil || page.Items[0].Values["parentTaskId"] != nil {
			t.Fatal("hidden root exposed", page)
		}
	}
	q.Offset = 0
	q.Search = "Draft"
	page, err = r.TaskWorkspace(ctx, admin, q)
	check(page, err, true)
	q.Search = "proof"
	page, err = r.TaskWorkspace(ctx, admin, q)
	if err != nil || len(page.Items) != 1 || len(page.TreeSections) != 0 || page.NextOffset != nil {
		t.Fatal("a filtered parent must end the tree", page, err)
	}
}
