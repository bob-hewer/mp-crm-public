package postgres

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	"mpcrm/internal/core/transfer"
)

const scheduledDeal = `{
 "fields":{"stage":{"type":"enum","settings":{"options":["new","won","lost"]}},
  "startTime":{"type":"datetime"},"endTime":{"type":"datetime"},"due":{"type":"datetime"},"day":{"type":"boolean"},"seconds":{"type":"duration"}},
 "settings":{"tasksEnabled":true, "bookingEnabled":true, "scheduleStartField":"startTime","scheduleEndField":"endTime","scheduleDurationField":"seconds","scheduleAllDayField":"day","taskDeadlineField":"due",
  "pipeline":{"field":"stage","stages":[{"key":"new","kind":"start"},{"key":"won","kind":"success"},{"key":"lost","kind":"failure"}],
  "transitions":[{"from":"new","to":"won"},{"from":"new","to":"lost"},{"from":"won","to":"new"},{"from":"lost","to":"new"}]}}
}`

func TestTaskCRMRoot(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, pipelineFiles(scheduledDeal))
	const begin = "2026-03-01T10:00:00Z"
	const finish = "2026-03-01T11:00:00Z"
	const due = "2026-03-02T10:00:00Z"
	deal := fCreate(t, r, p, "Deal", map[string]any{"name": "Session", "startTime": begin, "endTime": finish, "seconds": 3600, "due": due})
	target := records.Ref{Object: "Deal", ID: deal.ID}
	read := func() records.Row {
		t.Helper()
		page, err := r.TaskWorkspace(ctx, p, tasks.Query{Scope: "context", Object: "Deal", ID: deal.ID})
		if err != nil || len(page.Items) != 1 {
			t.Fatalf("expected one linked root: %+v %v", page, err)
		}
		return page.Items[0]
	}
	root := read()
	if root.Values["isCrmRoot"] != true || root.Values["name"] != "Session" || root.Values["start"] != begin || root.Values["end"] != finish || root.Values["deadline"] != due {
		t.Fatal(root)
	}
	if _, err := r.Update(ctx, p, "Task", root.ID, records.Change{Version: root.Version, Values: map[string]any{"isCrmRoot": false}}); err == nil {
		t.Fatal("root flag overwritten")
	}
	// A preview runs the same inverse transition, and rolls it back.
	edits := []tasks.Edit{{ID: root.ID, Version: root.Version, Values: map[string]any{"status": "completed", "deadline": finish}}}
	if _, err := r.TaskPlan(ctx, p, edits, true); err != nil {
		t.Fatal(err)
	}
	if d, err := r.Get(ctx, p, "Deal", deal.ID); err != nil || d.Values["stage"] != "new" || d.Version != deal.Version {
		t.Fatal(d, err)
	}
	if _, err := r.TaskPlan(ctx, p, edits, false); err != nil {
		t.Fatal(err)
	}
	state, err := r.Pipeline(ctx, p, target, 0)
	if err != nil || state.Stage != "won" || len(state.History) != 2 {
		t.Fatal(state, err)
	}
	if d, err := r.Get(ctx, p, "Deal", deal.ID); err != nil || d.Values["due"] != finish {
		t.Fatal(d, err)
	}
	if _, err = r.Transition(ctx, p, target, pipelines.Command{Version: state.Version, ModelRevision: state.ModelRevision, To: "new", Values: map[string]any{"name": "Reopened", "due": due}}, false); err != nil {
		t.Fatal(err)
	}
	updated := read()
	if updated.ID != root.ID || updated.Values["name"] != "Reopened" || updated.Values["deadline"] != due || updated.Values["status"] != "open" || updated.Values["completedAt"] != nil {
		t.Fatal(updated)
	}
	if _, err = r.Update(ctx, p, "Deal", deal.ID, records.Change{Version: state.Version + 1, Values: map[string]any{"due": "2026-02-01T00:00:00Z"}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
	if d, err := r.Get(ctx, p, "Deal", deal.ID); err != nil || d.Values["due"] != due {
		t.Fatal(d, err)
	}
	if list, err := r.TaskWorkspace(ctx, p, tasks.Query{Scope: "crm", Object: "Deal"}); err != nil || len(list.Items) != 1 || list.Items[0].ID != root.ID {
		t.Fatal(list, err)
	}
}

func TestTaskCRMRootCalendarDates(t *testing.T) {
	ctx := t.Context()
	spec := strings.ReplaceAll(scheduledDeal, `"type":"datetime"`, `"type":"date"`)
	spec = strings.ReplaceAll(spec, `"scheduleDurationField":"seconds","scheduleAllDayField":"day",`, "")
	r, _, actor := recordFixture(t, pipelineFiles(spec))
	source := fCreate(t, r, actor, "Deal", map[string]any{"name": "Festival", "startTime": "2026-03-29", "endTime": "2026-03-29", "due": "2026-04-04"})
	page, err := r.TaskWorkspace(ctx, actor, tasks.Query{Scope: "context", Object: "Deal", ID: source.ID})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	task := page.Items[0]
	if task.Values["allDay"] != true || task.Values["start"] != "2026-03-29T00:00:00Z" || task.Values["end"] != "2026-03-30T00:00:00Z" {
		t.Fatal(task)
	}
	update := func(end string) error {
		_, err := r.Update(ctx, actor, "Task", task.ID, records.Change{Version: task.Version, Values: map[string]any{"end": end}})
		return err
	}
	if err := update("2026-03-31T12:00:00Z"); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
	if err := update("2026-04-01T00:00:00Z"); err != nil {
		t.Fatal(err)
	}
	row, err := r.Get(ctx, actor, "Deal", source.ID)
	if err != nil || row.Values["endTime"] != "2026-03-31" {
		t.Fatal(row, err)
	}
	if err := r.Delete(ctx, actor, "Task", task.ID, task.Version+1); !errors.Is(err, records.ErrConflict) {
		t.Fatalf("archived a linked root: %v", err)
	}
}

func TestTaskCRMRootDurationWithoutEndField(t *testing.T) {
	ctx := t.Context()
	spec := strings.ReplaceAll(scheduledDeal, `"scheduleEndField":"endTime",`, "")
	r, _, actor := recordFixture(t, pipelineFiles(spec))
	source := fCreate(t, r, actor, "Deal", map[string]any{"name": "Studio", "startTime": "2026-01-02T15:00:00Z", "seconds": 3600})
	page, err := r.TaskWorkspace(ctx, actor, tasks.Query{Scope: "context", Object: "Deal", ID: source.ID})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	task := page.Items[0]
	if task.Values["end"] != "2026-01-02T16:00:00Z" {
		t.Fatal(task)
	}
	_, err = r.Update(ctx, actor, "Task", task.ID, records.Change{Version: task.Version, Values: map[string]any{"end": "2026-01-02T17:00:00Z", "duration": 7200}})
	if err != nil {
		t.Fatal(err)
	}
	row, err := r.Get(ctx, actor, "Deal", source.ID)
	if err != nil || fmt.Sprint(row.Values["seconds"]) != "7200" {
		t.Fatal(row, err)
	}
}

func TestTaskCRMRootDurationWithEmptyEnd(t *testing.T) {
	ctx := t.Context()
	r, _, actor := recordFixture(t, pipelineFiles(scheduledDeal))
	source := fCreate(t, r, actor, "Deal", map[string]any{"name": "Studio", "startTime": "2026-01-02T15:00:00Z", "seconds": 3600})
	read := func() records.Row {
		t.Helper()
		page, err := r.TaskWorkspace(ctx, actor, tasks.Query{Scope: "context", Object: "Deal", ID: source.ID})
		if err != nil || len(page.Items) != 1 {
			t.Fatal(page, err)
		}
		return page.Items[0]
	}
	root := read()
	if root.Values["end"] != "2026-01-02T16:00:00Z" || source.Values["endTime"] != nil {
		t.Fatal(source, root)
	}
	if _, err := r.Update(ctx, actor, "Deal", source.ID, records.Change{Version: source.Version,
		Values: map[string]any{"endTime": "2026-01-02T18:00:00Z"}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("accepted explicit end inconsistent with duration", err)
	}
	if _, err := r.Update(ctx, actor, "Deal", source.ID, records.Change{Version: source.Version,
		Values: map[string]any{"seconds": 7200}}); err != nil {
		t.Fatal(err)
	}
	updated := read()
	if updated.ID != root.ID || updated.Values["end"] != "2026-01-02T17:00:00Z" {
		t.Fatal(updated)
	}
}

func TestRestoreArchiveTaskCRMRoot(t *testing.T) {
	ctx := t.Context()
	f := publishedFactoryFixture(t)
	type obj = map[string]any
	admin, deal, task := records.NewID(), records.NewID(), records.NewID()
	const pipeline = "11111111-1234-4123-a123-123456789013"
	const entered = "2026-03-01T10:00:00Z"
	const due = "2026-03-04T10:00:00Z"
	row := func(id string, values obj) obj {
		values["record_id"] = id
		return obj{"identity": obj{"id": id, "version": 1, "created_at": entered, "created_by_user_id": admin}, "values": values, "relations": obj{}}
	}
	archive := migrationArchive(t, obj{
		"access":       obj{},
		"records:User": obj{admin: row(admin, obj{"accountType": "human", "displayName": "Owner", "isSystemAdministrator": true})},
		"entity:Deal": json.RawMessage(`{"formatVersion":2,"key":"Deal","titleField":"name",
 "ui":{"tasksEnabled":true,"taskDeadlineField":"due","schedule":{"mapping":{"enabled":true,"startField":"starts","endField":"ends"}}},
 "fields":{"name":{"type":"short_text","required":true},"due":{"type":"datetime"},"starts":{"type":"datetime"},"ends":{"type":"datetime"},
 "status":{"type":"enum","required":true,"defaultValue":"new","config":{"pipelineRole":"status","options":["new","won","lost"]}},
 "pipeline":{"type":"short_text","defaultValue":"` + pipeline + `","config":{"pipelineRole":"model"}},
 "stageEnteredAt":{"type":"datetime","config":{"pipelineRole":"enteredAt"}},
 "stageDuration":{"type":"duration","storage":"virtual","config":{"pipelineRole":"duration"}}}}`),
		"pipeline:Deal": json.RawMessage(`{"objectKey":"Deal","configuration":{"pipelines":[{"id":"` + pipeline + `","name":"Sale","key":"sale","isDefault":true,"stages":[
 {"id":"11111111-1234-4123-a123-123456789014","key":"new","label":"new","role":"start"},
 {"id":"11111111-1234-4123-a123-123456789015","key":"won","label":"won","role":"success"},
 {"id":"11111111-1234-4123-a123-123456789016","key":"lost","label":"lost","role":"failure"}],
 "transitions":[
 {"id":"11111111-1234-4123-a123-123456789017","fromStageId":"11111111-1234-4123-a123-123456789014","toStageId":"11111111-1234-4123-a123-123456789015"},
 {"id":"11111111-1234-4123-a123-123456789018","fromStageId":"11111111-1234-4123-a123-123456789014","toStageId":"11111111-1234-4123-a123-123456789016"}]}]}}`),
		"records:Deal":  obj{deal: row(deal, obj{"name": "Session", "status": "lost", "pipeline": pipeline, "stageEnteredAt": entered})},
		"records:Task":  obj{task: row(task, obj{"name": "Session", "isCrmRoot": true, "completed": true, "taskOutcome": "failure"})},
		"collaboration": obj{"mp_crm_task_root/1": obj{"object_key": "Deal", "record_id": deal, "task_id": task}},
	})
	process := func(digest string) (transfer.Review, error) {
		return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
	}
	preview, err := process("")
	if err != nil {
		t.Fatal(err, records.ValidationIssues(err))
	}
	if _, err := process(preview.Digest); err != nil {
		t.Fatal(err)
	}
	f.launch(t)
	root, err := f.repo.Get(ctx, f.actor, "Task", task)
	if err != nil || root.Values["status"] != "cancelled" || root.Values["outcome"] != nil {
		t.Fatal(root, err)
	}
	if _, err := f.repo.Update(ctx, f.actor, "Task", task, records.Change{Version: root.Version, Values: obj{"status": "open", "deadline": due}}); err != nil {
		t.Fatal(err)
	}
	source, err := f.repo.Get(ctx, f.actor, "Deal", deal)
	if err != nil || source.Values["status"] != "new" || source.Values["due"] != due {
		t.Fatal(source, err)
	}
	if _, err := f.repo.Update(ctx, f.actor, "Deal", deal, records.Change{Version: source.Version, Values: obj{"starts": entered}}); err != nil {
		t.Fatal(err)
	}
	page, err := f.repo.TaskWorkspace(ctx, f.actor, tasks.Query{Scope: "context", Object: "Deal", ID: deal})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != task || page.Items[0].Values["start"] != entered {
		t.Fatal("expected the original linked task after the next edit", page, err)
	}
}
