package postgres

import (
	"errors"
	"fmt"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	wf "mpcrm/internal/core/workflows"
)

func TestWorkflowRecordVersionPinnedBeforeWorkerStarts(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	row := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Original"})
	f.publish("rename", `{"label":"Rename","object":"Note","scope":"record","placements":["button"],"start":"change",
	"nodes":{"change":{"kind":"command","commands":[{"op":"update","object":"Note","id":{"ref":"context.id"},
	"version":{"ref":"context.version"},"values":{"name":{"literal":"Automatic"}}}]}}}`)
	start := func(key string) string {
		t.Helper()
		run, err := f.StartWorkflow(ctx, f.admin, "rename", "run", wf.Input{ID: row.ID}, key)
		if err != nil {
			t.Fatal(err)
		}
		return run.ID
	}
	stale := start("stale")
	if _, err := f.Update(ctx, f.admin, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"name": "Manual"}}); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if f.run(stale).Status != "failed" || f.rows()[0].Values["name"] != "Manual" {
		t.Fatal("a delayed command overwrote a newer record")
	}
	current := start("current")
	f.drain()
	if f.run(current).Status != "completed" || f.rows()[0].Values["name"] != "Automatic" {
		t.Fatal("the current record version was not captured")
	}
}

func TestWorkflowRestoreChecksVersionAndGrant(t *testing.T) {
	ctx := t.Context()
	r, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	q, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, p, q}
	actor := discussionMember(t, r, p, "reader@example.com")
	role := fCreate(t, r, p, "Role", map[string]any{"name": "Reader", "key": "reader", "users": []any{map[string]any{"id": actor.SubjectID}}})
	grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "all"}}
	if err := r.publishACL(ctx, p, "Note", records.ObjectACL{Grants: grants}); err != nil {
		t.Fatal(err)
	}
	row := fCreate(t, r, p, "Note", map[string]any{"name": "Archived"})
	if err := r.Delete(ctx, p, "Note", row.ID, row.Version); err != nil {
		t.Fatal(err)
	}
	deleted, err := r.GetTrash(ctx, p, "Note", row.ID)
	if err != nil {
		t.Fatal(err)
	}
	f.publish("recover", fmt.Sprintf(`{"label":"Recover","object":"Note","scope":"object","placements":["button"],
	"parameters":{"version":{"kind":"integer","required":true}},"start":"recover","nodes":{
	"recover":{"kind":"command","commands":[{"op":"restore","object":"Note","id":{"literal":"%s"},"version":{"ref":"input.version"}}],"next":"rename"},
	"rename":{"kind":"command","commands":[{"op":"update","object":"Note","id":{"ref":"recover.id"},"version":{"ref":"recover.version"},"values":{"name":{"literal":"Recovered"}}}],"next":"done"},
	"done":{"kind":"end"}}}`, row.ID))
	input := wf.Input{Values: map[string]any{"version": deleted.Version}}
	if _, err := f.StartWorkflow(ctx, actor, "recover", "run", input, "denied"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("reader could start a restore", err)
	}
	stale, err := f.StartWorkflow(ctx, p, "recover", "run", wf.Input{Values: map[string]any{"version": row.Version}}, "stale")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	if run := f.run(stale.ID); run.Status != "failed" || run.Node != "recover" || len(f.rows()) != 0 {
		t.Fatal("stale version must leave the record in the trash", run)
	}
	result, err := f.StartWorkflow(ctx, p, "recover", "run", input, "recover")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	if rows := f.rows(); f.run(result.ID).Status != "completed" || len(rows) != 1 || rows[0].ID != row.ID || rows[0].Values["name"] != "Recovered" {
		t.Fatal(f.run(result.ID), rows)
	}
}

func TestWorkflowTaskMoveChecksSourceAndBoardRules(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"settings":{"tasksEnabled":true}}`)}})
	q, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r, pool, p, q}
	list := fCreate(t, r, p, "TaskList", map[string]any{"name": "List"})
	board := fCreate(t, r, p, "TaskBoard", map[string]any{"name": "Target", "requireOutcome": true})
	task := fCreate(t, r, p, "Task", map[string]any{"name": "Task", "listId": list.ID})
	move := func(key, source, status, want string) {
		t.Helper()
		f.publish(key, fmt.Sprintf(`{"label":"Move","object":"Task","scope":"record","placements":["button"],"start":"move","nodes":{
		"move":{"kind":"command","commands":[{"op":"update","object":"Task","id":{"ref":"context.id"},"version":{"literal":%d},
		"taskSource":%s,"values":{"boardId":{"literal":"%s"},"assigneeId":{"ref":"context.actor"},"status":{"literal":"%s"}}}],"next":"done"},
		"done":{"kind":"end"}}}`, task.Version, source, board.ID, status))
		run, err := f.StartWorkflow(ctx, p, key, "run", wf.Input{ID: task.ID}, key)
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		if result := f.run(run.ID); result.Status != want {
			t.Fatal(key, result)
		}
		after, err := r.Get(ctx, p, "Task", task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if want != "completed" && after.Version != task.Version {
			t.Fatal("failed move changed the task", after)
		}
		if want == "completed" && (after.Values["boardId"] != board.ID || after.Values["assigneeId"] != p.SubjectID) {
			t.Fatal("missing destination or assignee", after)
		}
		task = after
	}
	backlog := fmt.Sprintf(`{"listId":{"literal":"%s"},"boardId":{"literal":null}}`, list.ID)
	move("wrongBoard", fmt.Sprintf(`{"boardId":{"literal":"%s"}}`, board.ID), "open", "failed")
	move("missingOutcome", backlog, "completed", "waiting")
	move("missingCRM", `{"crmObject":"Note"}`, "open", "failed")
	move("fromBacklog", backlog, "open", "completed")
	move("alreadyMoved", backlog, "open", "failed")
	note := fCreate(t, r, p, "Note", map[string]any{"name": "Context"})
	if err := r.TaskContext(ctx, p, task.ID, task.Version, records.Ref{Object: "Note", ID: note.ID}, false); err != nil {
		t.Fatal(err)
	}
	move("referenceOnly", `{"crmObject":"Note"}`, "in_progress", "failed")
	owners, err := r.TaskWorkspace(ctx, p, tasks.Query{Scope: "root", Object: "Note", ID: note.ID})
	if err != nil || len(owners.Items) != 1 {
		t.Fatal(owners, err)
	}
	task = fCreate(t, r, p, "Task", map[string]any{"name": "Child", "parentTaskId": owners.Items[0].ID})
	move("fromCRM", `{"crmObject":"Note"}`, "in_progress", "completed")
	inbox, err := f.WorkflowInbox(ctx, p)
	if err != nil || len(inbox) != 1 {
		t.Fatal(inbox, err)
	}
	stale := inbox[0]
	if err := f.RespondWorkflow(ctx, p, stale.ID, "answer", wf.Answer{Node: stale.Node, Values: map[string]any{"outcome": "Done"}}); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if run := f.run(stale.ID); run.Status != "failed" {
		t.Fatal("a response cannot bypass a stale version", run)
	}
}

func TestWorkflowTaskMoveAsksForTypeThenOutcome(t *testing.T) {
	ctx := t.Context()
	r, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	q, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, p, q}
	reviewer := discussionMember(t, r, p, "move-reviewer@example.com")
	role := fCreate(t, r, p, "Role", map[string]any{"name": "Reviewer", "key": "reviewer", "users": []any{map[string]any{"id": reviewer.SubjectID}}})
	for _, obj := range []string{"Task", "TaskBoard", "TaskType"} {
		grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}
		if err := r.publishACL(ctx, p, obj, records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	makeRow := func(obj string, values map[string]any) records.Row {
		return fCreate(t, f.RecordRepository, f.admin, obj, values)
	}
	from := makeRow("TaskBoard", map[string]any{"name": "First"})
	to := makeRow("TaskBoard", map[string]any{"name": "Second"})
	old := makeRow("TaskType", map[string]any{"name": "Source only", "boardId": from.ID})
	next := makeRow("TaskType", map[string]any{"name": "Delivery", "boardId": to.ID, "requireOutcome": true})
	task := makeRow("Task", map[string]any{"name": "Review", "boardId": from.ID, "taskTypeId": old.ID, "assigneeId": f.admin.SubjectID})
	f.publish("move", fmt.Sprintf(`{"label":"Move","object":"Task","scope":"record","placements":["button"],"start":"move","nodes":{
	"move":{"kind":"command","commands":[{"op":"update","object":"Task","id":{"ref":"context.id"},"version":{"literal":%d},
	"taskSource":{"boardId":{"literal":"%s"}},"moveResponsible":{"literal":"%s"},"values":{"boardId":{"literal":"%s"},"status":{"literal":"completed"}}}],"next":"done"},
	"done":{"kind":"end"}}}`, task.Version, from.ID, reviewer.SubjectID, to.ID))
	receipt, err := f.StartWorkflow(ctx, f.admin, "move", "run", wf.Input{ID: task.ID}, "move")
	if err != nil {
		t.Fatal(err)
	}
	check := func(field string) int64 {
		t.Helper()
		f.drain()
		run := f.run(receipt.ID)
		if run.Status != "waiting" || run.TaskMove == nil || run.TaskMove.Field != field || !run.Form[field].Required {
			t.Fatal("missing move form", run)
		}
		inbox, err := f.WorkflowInbox(ctx, reviewer)
		if err != nil || len(inbox) != 1 || inbox[0].TaskMove == nil || *inbox[0].TaskMove != *run.TaskMove || !inbox[0].Form[field].Required {
			t.Fatal("inbox", inbox, err)
		}
		if row, err := f.Get(ctx, f.admin, "Task", task.ID); err != nil || row.Version != task.Version {
			t.Fatal("a wait committed a partial task change", row, err)
		}
		if inbox[0].WaitRevision == 0 || inbox[0].WaitRevision != run.WaitRevision {
			t.Fatal("the run and inbox must identify the same prompt", inbox, run)
		}
		return inbox[0].WaitRevision
	}
	answer := func(field, value string, accept bool) {
		t.Helper()
		err := f.RespondWorkflow(ctx, reviewer, receipt.ID, "answer", wf.Answer{Node: "move", Values: map[string]any{field: value}})
		if accept && err != nil || !accept && !errors.Is(err, records.ErrInvalid) {
			t.Fatal("unexpected response", field, err)
		}
	}
	initial := check("taskTypeId")
	if err := f.RespondWorkflow(ctx, f.admin, receipt.ID, "answer", wf.Answer{Node: "move", Values: map[string]any{"taskTypeId": next.ID}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("only the chosen reviewer may respond", err)
	}
	shared := makeRow("TaskType", map[string]any{"name": "Shared"})
	available, err := f.Query(ctx, reviewer, "TaskType", records.Query{Filter: []byte(fmt.Sprintf(
		`{"op":"or","args":[{"field":"board.name","op":"isNull"},{"field":"board","op":"has","value":"%s"}]}`, to.ID))})
	if err != nil || len(available.Items) != 2 || available.Items[0].ID != next.ID && available.Items[1].ID != next.ID ||
		available.Items[0].ID != shared.ID && available.Items[1].ID != shared.ID {
		t.Fatal("board-compatible choices", available, err)
	}
	answer("taskTypeId", old.ID, false)
	answer("taskTypeId", next.ID, true)
	latest := check("outcome")
	stale := wf.Answer{Node: "move", WaitRevision: initial, Values: map[string]any{"outcome": "Stale answer"}}
	if err := f.RespondWorkflow(ctx, reviewer, receipt.ID, "answer", stale); !errors.Is(err, records.ErrConflict) {
		t.Fatal("same node advanced with the previous prompt's revision", err)
	}
	answer("taskTypeId", next.ID, false)
	answer("outcome", "   ", false)
	if err := f.RespondWorkflow(ctx, reviewer, receipt.ID, "answer", wf.Answer{Node: "move", WaitRevision: latest, Values: map[string]any{"outcome": "Ready"}}); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if run := f.run(receipt.ID); run.Status != "completed" || run.TaskMove != nil {
		t.Fatal(run)
	}
	if row, err := f.Get(ctx, f.admin, "Task", task.ID); err != nil || row.Version != task.Version+1 ||
		row.Values["taskTypeId"] != next.ID || row.Values["boardId"] != to.ID || row.Values["status"] != "completed" || row.Values["outcome"] != "Ready" {
		t.Fatal(row, err)
	}
}

func TestWorkflowTaskMoveInlineResolvesPlacement(t *testing.T) {
	ctx := t.Context()
	f := workflowDB(t)
	makeRow := func(obj string, values map[string]any) records.Row {
		t.Helper()
		return fCreate(t, f.RecordRepository, f.admin, obj, values)
	}
	from := makeRow("TaskBoard", map[string]any{"name": "Planning"})
	to := makeRow("TaskBoard", map[string]any{"name": "Support", "requireOutcome": true})
	firstList := makeRow("TaskList", map[string]any{"name": "Ideas", "boardId": from.ID})
	lastList := makeRow("TaskList", map[string]any{"name": "Resolved", "boardId": to.ID})
	firstType := makeRow("TaskType", map[string]any{"name": "Note", "boardId": from.ID})
	lastType := makeRow("TaskType", map[string]any{"name": "Incident", "boardId": to.ID})
	firstStage := makeRow("TaskStage", map[string]any{"name": "New", "boardId": from.ID})
	lastStage := makeRow("TaskStage", map[string]any{"name": "Closed", "boardId": to.ID, "outcome": "completed"})
	task := makeRow("Task", map[string]any{"name": "Check invoice", "boardId": from.ID,
		"listId": firstList.ID, "taskTypeId": firstType.ID, "stageId": firstStage.ID})
	f.publish("route", fmt.Sprintf(`{"label":"Route task","object":"Task","scope":"record","placements":["button"],"start":"move","nodes":{
	"move":{"kind":"command","label":"Hand over","delivery":"inline","commands":[{"op":"update","object":"Task","id":{"ref":"context.id"},
	"version":{"ref":"context.version"},"values":{"boardId":{"literal":"%s"},"stageId":{"literal":"%s"},"status":{"literal":"open"}}}]}}}`, to.ID, firstStage.ID))
	if actions, err := f.WorkflowActions(ctx, f.admin); err != nil || len(actions) != 1 || !actions[0].Inline {
		t.Fatal("launcher must watch for an inline prompt", actions, err)
	}
	receipt, err := f.StartWorkflow(ctx, f.admin, "route", "run", wf.Input{ID: task.ID}, "route")
	if err != nil {
		t.Fatal(err)
	}
	answers := map[string][2]string{
		"listId": {firstList.ID, lastList.ID}, "taskTypeId": {firstType.ID, lastType.ID},
		"stageId": {firstStage.ID, lastStage.ID}, "outcome": {" ", "Resolved"},
	}
	for len(answers) > 0 {
		f.drain()
		run := f.run(receipt.ID)
		if run.Status != "waiting" || run.TaskMove == nil || run.Assignee != f.admin.SubjectID || run.Delivery != "inline" || run.Root != run.ID {
			t.Fatal("expected a direct prompt", run)
		}
		field := run.TaskMove.Field
		options, ok := answers[field]
		if !ok || field != "outcome" && run.TaskMove.BoardID != to.ID {
			t.Fatal("repeated or misdirected prompt", run.TaskMove)
		}
		if row, err := f.Get(ctx, f.admin, "Task", task.ID); err != nil || row.Version != task.Version || row.Values["boardId"] != from.ID {
			t.Fatal("partial move before final response", row, err)
		}
		answer := func(value string) error {
			return f.RespondWorkflow(ctx, f.admin, run.ID, "answer", wf.Answer{Node: run.Node, Values: map[string]any{field: value}})
		}
		if err := answer(options[0]); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("accepted invalid answer", field, err)
		}
		inbox, err := f.WorkflowInbox(ctx, f.admin)
		if err != nil || len(inbox) != 1 || inbox[0].TaskMove == nil || *inbox[0].TaskMove != *run.TaskMove ||
			inbox[0].Root != receipt.ID || inbox[0].Delivery != "inline" {
			t.Fatal("cannot reopen the same prompt after an invalid answer", inbox, err)
		}
		if err := answer(options[1]); err != nil {
			t.Fatal(field, err)
		}
		delete(answers, field)
	}
	f.drain()
	if run := f.run(receipt.ID); run.Status != "completed" || run.TaskMove != nil {
		t.Fatal(run)
	}
	row, err := f.Get(ctx, f.admin, "Task", task.ID)
	if err != nil || row.Version != task.Version+1 || row.Values["boardId"] != to.ID ||
		row.Values["listId"] != lastList.ID || row.Values["stageId"] != lastStage.ID || row.Values["taskTypeId"] != lastType.ID ||
		row.Values["status"] != "completed" || row.Values["outcome"] != "Resolved" {
		t.Fatal("expected one complete move", row, err)
	}
}

func TestWorkflowReadRelationColumns(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{
	"fields":{"peer":{"type":"relation"},"markers":{"type":"relation_many"},"qty":{"type":"integer"}},
	"relations":{"peer":{"targets":["Note"]},"markers":{"targets":["Note"]}}}`)}})
	q, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r, pool, p, q}
	a := fCreate(t, r, p, "Note", map[string]any{"name": "A", "qty": 1})
	b := fCreate(t, r, p, "Note", map[string]any{"name": "B", "qty": 2})
	card := fCreate(t, r, p, "Note", map[string]any{"name": "Card", "qty": 3, "peerId": a.ID, "markers": []any{map[string]any{"id": b.ID}}})
	f.publish("relations", `{"label":"Read related notes","object":"Note","scope":"record","placements":["button"],"start":"card","nodes":{
	"card":{"kind":"read","object":"Note","id":{"ref":"context.id"},"fields":["peer","markers"],"next":"page"},
	"page":{"kind":"read","object":"Note","fields":["peer","markers"],"query":{"filter":{"field":"qty","op":"gt","value":2}},"next":"each"},
	"each":{"kind":"foreach","items":{"ref":"page.items"},"limit":1,"body":{"start":"rename","nodes":{
		"rename":{"kind":"command","commands":[{"op":"update","object":"Note","id":{"ref":"loop.item.peer.id"},"version":{"literal":1},"values":{"name":{"literal":"Peer"}}}],"next":"nested"},
		"nested":{"kind":"foreach","items":{"ref":"loop.item.markers.ids"},"limit":1,"body":{"start":"edit","nodes":{
			"edit":{"kind":"command","commands":[{"op":"update","object":"Note","id":{"ref":"loop.item"},"version":{"literal":1},"values":{"name":{"literal":"Marker"}}}]}
		}}}
	}},"next":"done"},"done":{"kind":"end","result":{"ref":"card.peer.id"}}}}`)
	run, err := f.StartWorkflow(ctx, p, "relations", "run", wf.Input{ID: card.ID}, "edit-related")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	if result := f.run(run.ID); result.Status != "completed" || result.Result != a.ID {
		t.Fatal(result)
	}
	for id, expected := range map[string]string{a.ID: "Peer", b.ID: "Marker"} {
		if row, err := r.Get(ctx, p, "Note", id); err != nil || row.Values["name"] != expected {
			t.Fatal(row, err)
		}
	}
}

func TestWorkflowReadPageFeedsInlineLoop(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	for i := 1; i <= 6; i++ {
		fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": fmt.Sprint(i), "qty": i})
	}
	f.publish("selectNotes", `{"label":"Select notes","object":"Note","scope":"object","placements":["button"],"start":"page","nodes":{
	"page":{"kind":"read","object":"Note","fields":["name","qty"],"query":{"filter":{"field":"qty","op":"lt","value":6},"sort":[{"field":"qty","desc":true}],"offset":1,"limit":2},"next":"each"},
	"each":{"kind":"foreach","items":{"ref":"page.items"},"limit":2,"body":{"start":"edit","nodes":{
		"edit":{"kind":"command","commands":[{"op":"update","object":"Note","id":{"ref":"loop.item.id"},"version":{"ref":"loop.item.version"},"values":{"qty":{"ref":"page.count"},"name":{"ref":"loop.item.name"}}}]}
	}},"next":"done"},"done":{"kind":"end","result":{"ref":"page.total"}}}}`)
	run, err := f.StartWorkflow(ctx, f.admin, "selectNotes", "run", wf.Input{}, "edit-page")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	if result := f.run(run.ID); result.Status != "completed" || fmt.Sprint(result.Result) != "5" {
		t.Fatal(result)
	}
	for _, row := range f.rows() {
		name := row.Values["name"].(string)
		if name == "3" || name == "4" {
			if row.Version != 2 || row.Values["qty"] != int64(2) {
				t.Fatal("selected row", row)
			}
		} else if row.Version != 1 {
			t.Fatal("unexpected update", row)
		}
	}
}

func TestWorkflowTaskBooking(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	create := func(object string, values map[string]any) records.Row {
		return fCreate(t, f.RecordRepository, f.admin, object, values)
	}
	room := create("PlanningResource", map[string]any{"name": "Room", "kind": "place", "capacity": 1, "timeZone": "UTC"})
	person := create("PlanningResource", map[string]any{"name": "Doctor", "kind": "person", "capacity": 1, "timeZone": "UTC", "contactId": f.admin.SubjectID})
	outside := create("PlanningResource", map[string]any{"name": "Other person", "kind": "person", "capacity": 1, "timeZone": "UTC"})
	people := create("TaskBoard", map[string]any{"name": "Consultations", "resources": []any{map[string]any{"id": person.ID}}})
	visits := create("TaskBoard", map[string]any{"name": "Visits", "autoBooking": true, "resources": []any{map[string]any{"id": room.ID}}})
	board := create("TaskBoard", map[string]any{"name": "Appointments", "requireOutcome": true, "autoBooking": true, "resources": []any{map[string]any{"id": room.ID}, map[string]any{"id": person.ID}}})
	typ := create("TaskType", map[string]any{"name": "Book a person", "personMode": "booking"})
	const start, end = "2026-03-02T10:00:00Z", "2026-03-02T11:00:00Z"
	visit := create("Task", map[string]any{"name": "Private visit", "boardId": people.ID, "start": start, "assigneeId": f.admin.SubjectID})
	other := create("Task", map[string]any{"name": "Other visit", "start": start, "end": end})
	move := func(key string, task records.Row, values string) wf.Run {
		t.Helper()
		f.publish(key, fmt.Sprintf(`{"label":"Book","object":"Task","scope":"record","placements":["button"],"start":"move","nodes":{
		"move":{"kind":"command","commands":[{"op":"update","object":"Task","id":{"ref":"context.id"},"version":{"ref":"context.version"},"values":%s}]}}}`, values))
		receipt, err := f.StartWorkflow(ctx, f.admin, key, "run", wf.Input{ID: task.ID}, key)
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		return f.run(receipt.ID)
	}
	booking := func(task records.Row, label string) records.Row {
		t.Helper()
		page, err := f.TaskAssignments(ctx, f.admin, task.ID)
		if err != nil || len(page.Items) != 1 || page.Items[0].Values["name"] != label {
			t.Fatal(page, err)
		}
		return page.Items[0]
	}
	regular := create("Task", map[string]any{"name": "Ordinary", "start": start, "end": end})
	if result := move("ordinary", regular, fmt.Sprintf(`{"taskTypeId":{"literal":"%s"}}`, typ.ID)); result.Status != "completed" {
		t.Fatal("type alone requested booking", result)
	}
	if page, err := f.TaskAssignments(ctx, f.admin, regular.ID); err != nil || len(page.Items) != 0 {
		t.Fatal("type alone booked a person", page, err)
	}
	run := move("book", visit, fmt.Sprintf(`{"taskTypeId":{"literal":"%s"}}`, typ.ID))
	if run.Status != "waiting" || run.TaskMove == nil || run.TaskMove.Field != "resourceId" || run.TaskMove.BoardID != people.ID || !run.Form["end"].Required || run.Form["resourceId"].Target != "PlanningResource" {
		t.Fatal(run)
	}
	if current, err := f.Get(ctx, f.admin, "Task", visit.ID); err != nil || current.Version != visit.Version {
		t.Fatal("partial update", current, err)
	}
	answer := func(id string) error {
		return f.RespondWorkflow(ctx, f.admin, run.ID, "answer", wf.Answer{Node: "move", Values: map[string]any{"resourceId": id, "end": end}})
	}
	if err := answer(room.ID); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("non-person accepted", err)
	}
	if err := answer(outside.ID); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("non-board person accepted", err)
	}
	if err := answer(person.ID); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if done := f.run(run.ID); done.Status != "completed" {
		t.Fatal(done)
	}
	initial := booking(visit, "Doctor")
	toBoard := fmt.Sprintf(`{"boardId":{"literal":"%s"}}`, board.ID)
	if result := move("board", other, fmt.Sprintf(`{"boardId":{"literal":"%s"}}`, visits.ID)); result.Status != "completed" {
		t.Fatal(result)
	}
	booking(other, "Visits")
	if result := move("busy", visit, toBoard); result.Status != "failed" {
		t.Fatal("overlapping mandatory slot", result)
	}
	if current, err := f.Get(ctx, f.admin, "Task", visit.ID); err != nil || current.Values["boardId"] != people.ID || current.Values["taskTypeId"] != typ.ID {
		t.Fatal("partial update", current, err)
	}
	if result := move("shift", visit, fmt.Sprintf(`{"boardId":{"literal":"%s"},"start":{"literal":"2026-03-02T11:00:00Z"},"end":{"literal":"2026-03-02T12:00:00Z"}}`, board.ID)); result.Status != "completed" {
		t.Fatal(result)
	}
	updated := booking(visit, "Doctor")
	if updated.ID != initial.ID || updated.Version <= initial.Version || updated.Values["start"] == initial.Values["start"] {
		t.Fatal(updated)
	}
	slots, err := f.planningTargets(ctx, f.admin, "Occupancy", "booking", []string{updated.ID}, records.Query{})
	if err != nil || len(slots.Items) != 2 {
		t.Fatal(slots, err)
	}
	finish := move("finish", visit, `{"status":{"literal":"completed"}}`)
	if finish.Status != "waiting" || finish.TaskMove == nil || finish.TaskMove.Field != "outcome" {
		t.Fatal("status-only move did not ask for the outcome", finish)
	}
	if err := f.RespondWorkflow(ctx, f.admin, finish.ID, "answer", wf.Answer{Node: "move", Values: map[string]any{"outcome": "Visited"}}); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if done := f.run(finish.ID); done.Status != "completed" {
		t.Fatal(done)
	}
	pending := create("Task", map[string]any{"name": "New visit", "boardId": people.ID, "start": "2026-03-02T13:00:00Z", "end": "2026-03-02T14:00:00Z"})
	stale := move("stale", pending, fmt.Sprintf(`{"taskTypeId":{"literal":"%s"}}`, typ.ID))
	if err := f.RespondWorkflow(ctx, f.admin, stale.ID, "answer", wf.Answer{Node: "move", Values: map[string]any{"resourceId": person.ID}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.Update(ctx, f.admin, "PlanningResource", person.ID, records.Change{Version: person.Version, Values: map[string]any{"name": "Changed"}}); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if done := f.run(stale.ID); done.Status != "failed" {
		t.Fatal("stale resource accepted", done)
	}
	if current, err := f.Get(ctx, f.admin, "Task", pending.ID); err != nil || current.Version != pending.Version {
		t.Fatal("stale resource resulted in a partial change", current, err)
	}
}

func TestWorkflowTaskMoveAssignmentCanRetryAfterListRestore(t *testing.T) {
	ctx := t.Context()
	f := workflowDB(t)
	list := fCreate(t, f.RecordRepository, f.admin, "TaskList", map[string]any{"name": "Review"})
	board := fCreate(t, f.RecordRepository, f.admin, "TaskBoard", map[string]any{"name": "Target", "requireOutcome": true})
	task := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Pending", "boardId": board.ID})
	f.publish("resolve", fmt.Sprintf(`{"label":"Resolve","object":"Task","scope":"record","placements":["button"],"start":"move","nodes":{
	"move":{"kind":"command","delivery":"inline","task":{"fields":{"listId":{"literal":%q}}},
	"commands":[{"op":"update","object":"Task","id":{"ref":"context.id"},"version":{"ref":"context.version"},"values":{"status":{"literal":"completed"}}}]}}}`, list.ID))
	if err := f.Delete(ctx, f.admin, "TaskList", list.ID, list.Version); err != nil {
		t.Fatal(err)
	}
	run, err := f.StartWorkflow(ctx, f.admin, "resolve", "run", wf.Input{ID: task.ID}, "move")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	if failed := f.run(run.ID); failed.Status != "failed" || failed.TaskID != "" || failed.Assignee != "" {
		t.Fatal(failed)
	}
	if page, err := f.TaskWorkspace(ctx, f.admin, tasks.Query{Scope: "all"}); err != nil || len(page.Items) != 1 || page.Items[0].Version != task.Version {
		t.Fatal("partial move or assignment", page, err)
	}
	if _, err := f.Restore(ctx, f.admin, "TaskList", list.ID, list.Version+1); err != nil {
		t.Fatal(err)
	}
	if err := f.RespondWorkflow(ctx, f.admin, run.ID, "retry", wf.Answer{}); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if waiting := f.run(run.ID); waiting.Status != "waiting" || waiting.TaskID == "" || waiting.TaskMove == nil || waiting.TaskMove.Field != "outcome" {
		t.Fatal(waiting)
	}
}
