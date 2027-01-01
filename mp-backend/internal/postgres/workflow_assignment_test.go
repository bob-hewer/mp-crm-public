package postgres

import (
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	wf "mpcrm/internal/core/workflows"
)

// P0: waiting, answering and the ordinary Task write surface must agree.
func TestWorkflowAssignmentLifecycle(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("review", `{"label":"Review","object":"Note","scope":"object","placements":["button"],"start":"ask","nodes":{
 "ask":{"kind":"approval","assignee":{"ref":"context.actor"},"task":{"title":"Review terms"},"next":"end","else":"end"},
 "end":{"kind":"end"}}}`)
	start, err := f.StartWorkflow(ctx, f.admin, "review", "run", wf.Input{}, "request")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	rows, err := f.List(ctx, f.admin, "Task", records.ListOptions{Limit: 10})
	if err != nil || len(rows) != 1 || rows[0].Values["name"] != "Review terms" || rows[0].Values["assigneeId"] != f.admin.SubjectID {
		t.Fatal("waiting task", rows, err)
	}
	row := rows[0]
	if _, err = f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version, Values: map[string]any{"status": "completed"}}); err == nil {
		t.Fatal("completed without answering")
	}
	if err = f.Archive(ctx, f.admin, "Task", row.ID, row.Version); err == nil {
		t.Fatal("deleted without cancellation")
	}
	board := fCreate(t, f.RecordRepository, f.admin, "TaskBoard", map[string]any{"name": "Delivery"})
	end := fCreate(t, f.RecordRepository, f.admin, "TaskStage", map[string]any{"name": "Done", "boardId": board.ID, "outcome": "completed"})
	edits := []tasks.Edit{{ID: row.ID, Version: row.Version, Values: map[string]any{"boardId": board.ID, "stageId": end.ID}}}
	for _, preview := range []bool{true, false} {
		if _, err = f.TaskPlan(ctx, f.admin, edits, preview); err == nil {
			t.Fatal("stage completion without an answer", preview)
		}
	}
	answer := wf.Answer{Node: "ask", Values: map[string]any{"approved": true}}
	if err = f.RespondWorkflow(ctx, f.admin, start.ID, "answer", answer); err != nil {
		t.Fatal(err)
	}
	if err = f.RespondWorkflow(ctx, f.admin, start.ID, "answer", answer); err == nil {
		t.Fatal("duplicate")
	}
	f.drain()
	rows, err = f.List(ctx, f.admin, "Task", records.ListOptions{Limit: 10})
	if err != nil || len(rows) != 1 || rows[0].ID != row.ID || rows[0].Values["status"] != "completed" || f.run(start.ID).Status != "completed" {
		t.Fatal("completed task", rows, err)
	}
}

func TestWorkflowTaskDeletionCancelsParallelWaits(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("review", `{"label":"Review","object":"Note","scope":"object","placements":["button"],"start":"fork","nodes":{
 "fork":{"kind":"parallel","branches":[{"start":"one","nodes":{"one":{"kind":"approval","assignee":{"ref":"context.actor"},"task":{"title":"First"}}}},{"start":"two","nodes":{"two":{"kind":"approval","assignee":{"ref":"context.actor"},"task":{"title":"Second"}}}}]}}}`)
	start, err := f.StartWorkflow(ctx, f.admin, "review", "run", wf.Input{}, "request")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	rows, err := f.List(ctx, f.admin, "Task", records.ListOptions{Limit: 10})
	if err != nil || len(rows) != 2 {
		t.Fatal(rows, err)
	}
	row := rows[0]
	if row.WorkflowTask == nil || !row.WorkflowTask.CanCancel || row.WorkflowTask.RunID == "" {
		t.Fatal(row)
	}
	if err = f.CancelWorkflowTask(ctx, f.admin, row.ID, row.Version+1); err == nil {
		t.Fatal("stale confirmation")
	}
	if err = f.CancelWorkflowTask(ctx, f.admin, row.ID, row.Version); err != nil {
		t.Fatal(err)
	}
	if f.run(start.ID).Status != "cancelled" {
		t.Fatal("run still active")
	}
	if inbox, err := f.WorkflowInbox(ctx, f.admin); err != nil || len(inbox) != 0 {
		t.Fatal(inbox, err)
	}
	if err = f.RespondWorkflow(ctx, f.admin, row.WorkflowTask.RunID, "answer", wf.Answer{Node: "one", Values: map[string]any{"approved": true}}); err == nil {
		t.Fatal("stale answer")
	}
	gone, err := f.GetTrash(ctx, f.admin, "Task", row.ID)
	if err != nil {
		t.Fatal(err)
	}
	restored, err := f.Restore(ctx, f.admin, "Task", row.ID, gone.Version)
	if err != nil || restored.WorkflowTask != nil || f.run(start.ID).Status != "cancelled" {
		t.Fatal(restored, err)
	}
	sibling, err := f.Get(ctx, f.admin, "Task", rows[1].ID)
	if err != nil || sibling.WorkflowTask != nil || sibling.Values["status"] != "cancelled" {
		t.Fatal(sibling, err)
	}
}

// P1: a saved workflow template creates no record until its human wait.
func TestWorkflowTypedAssignment(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("review", `{"label":"Review","object":"Note","scope":"object","placements":["button"],"parameters":{"name":{"kind":"text","required":true}},"start":"ask","nodes":{
 "ask":{"kind":"approval","assignee":{"ref":"context.actor"},"task":{"template":true,"title":"Check {input.name}","description":"Decide","fields":{"priority":{"literal":"high"},"description":{"literal":{"schemaVersion":1,"doc":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Details {input.name}"}]}]}}}}},"next":"end","else":"end"},
 "end":{"kind":"end"}}}`)
	if rows, err := f.List(ctx, f.admin, "Task", records.ListOptions{Limit: 10}); err != nil || len(rows) != 0 {
		t.Fatal(rows, err)
	}
	_, err := f.StartWorkflow(ctx, f.admin, "review", "run", wf.Input{Values: map[string]any{"name": "Example"}}, "request")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	inbox, err := f.WorkflowInbox(ctx, f.admin)
	if err != nil || len(inbox) != 1 || inbox[0].TaskID == "" || inbox[0].Task.Fields != nil {
		t.Fatal(inbox, err)
	}
	task, err := f.Get(ctx, f.admin, "Task", inbox[0].TaskID)
	raw, _ := json.Marshal(task.Values["description"])
	if err != nil || task.Values["name"] != "Check Example" || task.Values["priority"] != "high" || !strings.Contains(string(raw), "Details Example") {
		t.Fatal(task, err)
	}
}

// A private source can supply a title without disclosing it through the stored Task.
func TestWorkflowAssignmentSourceValues(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	source := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Current"})
	f.publish("review", `{"label":"Review","object":"Note","scope":"record","placements":["button"],"start":"fetch","nodes":{
 "fetch":{"kind":"read","object":"Note","id":{"ref":"context.id"},"fields":["name"],"next":"ask"},
 "ask":{"kind":"approval","assignee":{"ref":"context.actor"},"task":{"template":true,"title":"Check {fetch.name} at {{NOW()}}","fields":{"description":{"literal":{"schemaVersion":1,"doc":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Details {fetch.name}"}]}]}}}}},"next":"end","else":"end"},
 "end":{"kind":"end"}}}`)
	_, err := f.StartWorkflow(ctx, f.admin, "review", "run", wf.Input{ID: source.ID}, "request")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	inbox, err := f.WorkflowInbox(ctx, f.admin)
	if err != nil || len(inbox) != 1 {
		t.Fatal(inbox, err)
	}
	task, err := f.Get(ctx, f.admin, "Task", inbox[0].TaskID)
	raw, _ := json.Marshal(task.Values["description"])
	if err != nil || !strings.HasPrefix(inbox[0].Task.Title, "Check Current at ") || task.Values["name"] != inbox[0].Task.Title || !strings.Contains(string(raw), "Details Current") {
		t.Fatal(task, err)
	}
	stored, err := f.ExportRows(ctx, f.admin, "Task", []string{task.ID})
	if err != nil || len(stored) != 1 || stored[0].Values["name"] != strings.Replace(inbox[0].Task.Title, "Current", "…", 1) {
		t.Fatal(stored, err)
	}
}

// P1: list placement must not hide an outstanding action from its recipient.
func TestWorkflowAssignmentInList(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	list := fCreate(t, f.RecordRepository, f.admin, "TaskList", map[string]any{"name": "Sprint"})
	f.publish("review", `{"label":"Review","object":"Note","scope":"object","placements":["button"],"start":"ask","nodes":{
 "ask":{"kind":"approval","assignee":{"ref":"context.actor"},"task":{"title":"With list","fields":{"listId":{"literal":"`+list.ID+`"}}},"next":"end","else":"end"},
 "end":{"kind":"end"}}}`)
	_, err := f.StartWorkflow(ctx, f.admin, "review", "run", wf.Input{}, "request")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	page, err := f.TaskWorkspace(ctx, f.admin, tasks.Query{Scope: "inbox"})
	if err != nil || len(page.Items) != 1 || page.Items[0].Values["listId"] != list.ID {
		t.Fatal(page, err)
	}
}

// P0: a pre-upgrade request keeps its existing link. Running catalog
// reconciliation twice must neither duplicate its card nor resume the run.
func TestWorkflowAssignmentUpgrade(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("review", `{"label":"Review","object":"Note","scope":"object","placements":["button"],"start":"ask","nodes":{
 "ask":{"kind":"approval","assignee":{"ref":"context.actor"},"task":{"title":"Check terms"},"next":"end","else":"end"},
 "end":{"kind":"end"}}}`)
	run, err := f.StartWorkflow(ctx, f.admin, "review", "run", wf.Input{}, "request")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	old := f.run(run.ID)
	if _, err = f.pool.Exec(ctx, "UPDATE "+workflowRuns+" SET task_id=NULL WHERE id=$1", run.ID); err != nil {
		t.Fatal(err)
	}
	if err = f.Delete(ctx, f.admin, "Task", old.TaskID, 1); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err = f.RecordRepository.run(ctx, f.admin, func(tx *recordTx) error { return reconcileWorkflowAssignments(ctx, tx.Tx, tx.cat) }); err != nil {
			t.Fatal(err)
		}
	}
	current := f.run(run.ID)
	rows, err := f.List(ctx, f.admin, "Task", records.ListOptions{Limit: 10})
	if err != nil || len(rows) != 1 || rows[0].ID != current.TaskID || rows[0].Values["name"] != "Check terms" || current.WaitRevision != old.WaitRevision {
		t.Fatal(rows, err)
	}
	if err = f.RespondWorkflow(ctx, f.admin, run.ID, "answer", wf.Answer{Node: current.Node, WaitRevision: current.WaitRevision, Values: map[string]any{"approved": true}}); err != nil {
		t.Fatal(err)
	}
	row, err := f.Get(ctx, f.admin, "Task", current.TaskID)
	if err != nil || row.Values["status"] != "completed" || row.WorkflowTask != nil {
		t.Fatal(row, err)
	}
}

// P0: the browser pages the projected task, internal reads keep the public copy.
func TestWorkflowAssignmentPageBudget(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	// Each resolved description takes 864,000 bytes of escaped JSON text.
	source := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": strings.Repeat("<", 120)})
	f.publish("review", `{"label":"Review","object":"Note","scope":"record","placements":["button"],"start":"fetch","nodes":{
 "fetch":{"kind":"read","object":"Note","id":{"ref":"context.id"},"fields":["name"],"next":"ask"},
 "ask":{"kind":"approval","assignee":{"ref":"context.actor"},"task":{"template":true,"title":"Review","fields":{"description":{"literal":{"schemaVersion":1,"doc":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"`+strings.Repeat("{fetch.name}", 1200)+`"}]}]}}}}},"next":"end","else":"end"},
 "end":{"kind":"end"}}}`)
	for range 5 {
		if _, err := f.StartWorkflow(ctx, f.admin, "review", "run", wf.Input{ID: source.ID}, records.NewID()); err != nil {
			t.Fatal(err)
		}
	}
	f.drain()
	query := records.Query{Fields: []string{"description"}, Limit: 5, Sort: []records.QuerySort{{Field: "position"}}}
	var stored records.QueryPage
	if err := f.RecordRepository.run(ctx, f.admin, func(tx *recordTx) error {
		var err error
		repo := RecordRepository{transaction: tx}
		stored, err = repo.Query(ctx, f.admin, "Task", query)
		return err
	}); err != nil || len(stored.Items) != 5 {
		t.Fatal("stored page", len(stored.Items), err)
	}
	raw, err := json.Marshal(stored.Items)
	if err != nil || !strings.Contains(string(raw), "…") || strings.Contains(string(raw), `\u003c`) {
		t.Fatal("internal query exposed the source", err)
	}
	check := func(rows []records.Row, start int) {
		t.Helper()
		for i, row := range rows {
			if row.ID != stored.Items[start+i].ID {
				t.Fatalf("unexpected row at %d", start+i)
			}
		}
	}
	first, err := f.Query(ctx, f.admin, "Task", query)
	if err != nil || len(first.Items) != 4 || first.NextCursor == "" {
		t.Fatal("cursor page", len(first.Items), err)
	}
	query.Cursor = first.NextCursor
	last, err := f.Query(ctx, f.admin, "Task", query)
	if err != nil || len(last.Items) != 1 || last.NextCursor != "" {
		t.Fatal("cursor continuation", len(last.Items), err)
	}
	check(first.Items, 0)
	check(last.Items, 4)
	q := tasks.Query{Scope: "inbox", Limit: 5, Fields: query.Fields}
	page, err := f.TaskWorkspace(ctx, f.admin, q)
	if err != nil || len(page.Items) != 4 || page.NextOffset == nil || *page.NextOffset != 4 {
		t.Fatal("offset page", len(page.Items), err)
	}
	check(page.Items, 0)
	q.Offset = *page.NextOffset
	page, err = f.TaskWorkspace(ctx, f.admin, q)
	if err != nil || len(page.Items) != 1 || page.NextOffset != nil {
		t.Fatal("offset continuation", len(page.Items), err)
	}
	check(page.Items, 4)
}
