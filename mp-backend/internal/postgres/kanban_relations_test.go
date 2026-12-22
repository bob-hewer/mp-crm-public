package postgres

import (
	"encoding/json"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestKanbanSubtaskAcrossBoards(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	type values = map[string]any
	add := func(object string, fields values) records.Row {
		t.Helper()
		return fCreate(t, r, p, object, fields)
	}
	list := add("TaskList", values{"name": "Publishing"})
	editor := add("TaskBoard", values{"name": "Editorial", "listId": list.ID})
	print := add("TaskBoard", values{"name": "Production", "listId": list.ID})
	review := add("TaskStage", values{"name": "Proof", "boardId": print.ID})
	rules := &records.ColumnRules{Entry: json.RawMessage(`[{"op":"not","args":[{"field":"subtasks","op":"exists","args":[{"op":"and","args":[
		{"field":"board","op":"has","value":"` + print.ID + `"},
		{"field":"stage","op":"has","value":"` + review.ID + `"},
		{"field":"priority","op":"eq","value":"high"}
	]}]}]}]`)}
	publish, err := r.Create(ctx, p, "TaskStage", records.Change{Values: values{"name": "Publish", "boardId": editor.ID}, ColumnRules: rules})
	if err != nil {
		t.Fatal("save a single subtask predicate", err)
	}
	parent := add("Task", values{"name": "Book", "listId": list.ID, "boardId": editor.ID})
	edit := tasks.Edit{ID: parent.ID, Version: parent.Version, Values: values{"stageId": publish.ID, "position": 42}}
	if _, err := r.TaskPlan(ctx, p, []tasks.Edit{edit}, true); err != nil {
		t.Fatal("no subtasks", err)
	}
	add("Task", values{"name": "Proofread", "parentTaskId": parent.ID, "listId": list.ID, "boardId": print.ID, "stageId": review.ID})
	cover := add("Task", values{"name": "Cover", "parentTaskId": parent.ID, "listId": list.ID, "boardId": print.ID, "priority": "high"})
	before, err := r.Get(ctx, p, "Task", parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	edit.Version = before.Version
	if _, err := r.TaskPlan(ctx, p, []tasks.Edit{edit}, true); err != nil {
		t.Fatal("the two subtasks must not satisfy a single filter together", err)
	}
	cover, err = r.Update(ctx, p, "Task", cover.ID, records.Change{Version: cover.Version, Values: values{"stageId": review.ID}})
	if err != nil {
		t.Fatal(err)
	}
	for _, preview := range []bool{false, true} {
		_, err = r.TaskPlan(ctx, p, []tasks.Edit{edit}, preview)
		if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != "kanban_entry" {
			t.Fatal("a subtask moved between preview and commit", preview, issues, err)
		}
	}
	after, err := r.Get(ctx, p, "Task", parent.ID)
	if err != nil || after.Version != before.Version || after.Values["position"] != before.Values["position"] || after.Values["stageId"] != before.Values["stageId"] {
		t.Fatal("the refused move changed the parent", after, err)
	}
	if _, err = r.Update(ctx, p, "Task", cover.ID, records.Change{Version: cover.Version, Values: values{"status": "completed"}}); err != nil {
		t.Fatal(err)
	}
	if _, err = r.TaskPlan(ctx, p, []tasks.Edit{edit}, false); err != nil {
		t.Fatal("no remaining match", err)
	}
}

func TestKanbanParentEffectiveColumn(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	type values = map[string]any
	add := func(object string, fields values) records.Row {
		t.Helper()
		return fCreate(t, r, p, object, fields)
	}
	list := add("TaskList", values{"name": "Campaign"})
	release := add("TaskBoard", values{"name": "Release", "listId": list.ID})
	art := add("TaskBoard", values{"name": "Art", "listId": list.ID})
	columns, err := r.Query(ctx, p, "TaskStage", records.Query{Fields: []string{"name"}, Filter: json.RawMessage(`{"field":"board","op":"has","value":"` + release.ID + `"}`), Sort: []records.QuerySort{{Field: "position"}}, Limit: 10})
	if err != nil || len(columns.Items) != 4 {
		t.Fatal(columns, err)
	}
	first, second := columns.Items[0].ID, columns.Items[1].ID
	rules := &records.ColumnRules{Entry: json.RawMessage(`[{"field":"parentTask","op":"exists","args":[{"op":"and","args":[
        {"field":"board","op":"has","value":"` + release.ID + `"},
        {"field":"stage","op":"has","value":"` + first + `"},
        {"field":"status","op":"eq","value":"in_progress"}
    ]}]}]`)}
	gate, err := r.Create(ctx, p, "TaskStage", records.Change{Values: values{"name": "Draw", "boardId": art.ID}, ColumnRules: rules})
	if err != nil {
		t.Fatal("parent condition", err)
	}
	parent := add("Task", values{"name": "Release", "listId": list.ID, "boardId": release.ID, "stageId": second})
	child := add("Task", values{"name": "Illustrate", "listId": list.ID, "boardId": art.ID, "parentTaskId": parent.ID})
	parent, err = r.Get(ctx, p, "Task", parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	start := records.Node{Object: "Task", ID: parent.ID, Version: parent.Version, Values: values{"status": "in_progress"}}
	draw := records.Node{Object: "Task", ID: child.ID, Version: child.Version, Values: values{"stageId": gate.ID}}
	if _, err := r.ValidateEdits(ctx, p, draw, nil, nil); len(records.ValidationIssues(err)) != 1 || records.ValidationIssues(err)[0].Code != "kanban_entry" {
		t.Fatal("the parent is not in progress", err)
	}
	if _, err := r.ValidateEdits(ctx, p, draw, []records.Node{start}, nil); err != nil {
		t.Fatal("use the proposed parent and its first matching column in the card preview", err)
	}
	parent, err = r.Update(ctx, p, "Task", start.ID, records.Change{Version: start.Version, Values: start.Values})
	if err != nil || parent.Values["stageId"] != nil {
		t.Fatal("status change should clear the explicit column", parent, err)
	}
	edit := tasks.Edit{ID: draw.ID, Version: draw.Version, Values: draw.Values}
	if _, err := r.TaskPlan(ctx, p, []tasks.Edit{edit}, true); err != nil {
		t.Fatal("displayed column of parent", err)
	}
	parent, err = r.Update(ctx, p, "Task", parent.ID, records.Change{Version: parent.Version, Values: values{"stageId": second}})
	if err != nil || parent.Values["status"] != "in_progress" {
		t.Fatal("second open column", err)
	}
	if _, err := r.TaskPlan(ctx, p, []tasks.Edit{edit}, false); len(records.ValidationIssues(err)) != 1 || records.ValidationIssues(err)[0].Code != "kanban_entry" {
		t.Fatal("a different column with the same outcome cannot pass", err)
	}
	if _, err := r.TaskPlan(ctx, p, []tasks.Edit{edit, {ID: parent.ID, Version: parent.Version, Values: values{"stageId": first}}}, false); err != nil {
		t.Fatal("atomic return to the first column", err)
	}
}
