package postgres

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	"mpcrm/internal/core/transfer"
	"mpcrm/resources"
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
	events, err := r.Calendar(ctx, p, presentation.Calendar{From: "2026-03-01", To: "2026-03-03", TimeZone: "UTC", Sources: []presentation.Source{
		{Object: "Deal", StartField: "startTime", EndField: "endTime", PreferRoot: true},
		{Object: "Deal", StartField: "due", PreferRoot: true},
		{Object: "Deal", StartField: "startTime"},
	}})
	if err != nil || len(events.Items) != 2 || events.Items[0].Source != 2 || events.Items[1].Source != 1 {
		t.Fatalf("calendar should retain only standalone schedule and deadline: %+v %v", events, err)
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
	child := fCreate(t, r, p, "Task", map[string]any{"name": "Session", "parentTaskId": root.ID, "start": begin, "end": finish})
	if list, err := r.TaskWorkspace(ctx, p, tasks.Query{Scope: "crm", Object: "Deal", ExcludeRoots: true, From: begin, To: finish, Limit: 1, IncludeTotal: true}); err != nil || len(list.Items) != 1 || list.Items[0].ID != child.ID || list.NextOffset != nil {
		t.Fatal(list, err)
	}
	if list, err := r.TaskWorkspace(ctx, p, tasks.Query{Scope: "crm", Object: "Deal"}); err != nil || len(list.Items) != 2 {
		t.Fatal(list, err)
	}
}

func TestTaskCRMRootPipelineSubtasks(t *testing.T) {
	ctx := t.Context()
	r, _, actor := recordFixture(t, pipelineFiles(scheduledDeal))
	type values = map[string]any
	for _, target := range []struct{ stage, status string }{{"won", "completed"}, {"lost", "cancelled"}} {
		t.Run(target.stage, func(t *testing.T) {
			deal := fCreate(t, r, actor, "Deal", values{"name": "Session"})
			ref := records.Ref{Object: "Deal", ID: deal.ID}
			page, err := r.TaskWorkspace(ctx, actor, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
			if err != nil || len(page.Items) != 1 {
				t.Fatal(page, err)
			}
			root := page.Items[0]
			child := fCreate(t, r, actor, "Task", values{"name": "Private work", "parentTaskId": root.ID, "deadline": "2026-03-05T10:00:00Z"})
			state, err := r.Pipeline(ctx, actor, ref, 0)
			if err != nil {
				t.Fatal(err)
			}
			cmd := pipelines.Command{Version: state.Version, ModelRevision: state.ModelRevision, To: target.stage}
			blocked := func(code string) {
				t.Helper()
				for _, preview := range []bool{true, false} {
					_, err := r.Transition(ctx, actor, ref, cmd, preview)
					if err == nil {
						t.Fatalf("preview=%v: transition accepted despite %s", preview, code)
					}
					failure := recordhttp.Failure(err)
					if failure.Status != 400 || len(failure.Issues) != 1 {
						t.Fatalf("preview=%v: expected %s, got %+v", preview, code, failure)
					}
					issue := failure.Issues[0]
					if issue.Code != code || issue.Object != "Task" || issue.ID != "" || len(issue.Params) != 0 || len(issue.CausedBy) != 0 {
						t.Fatalf("preview=%v: expected only %s, got %+v", preview, code, issue)
					}
				}
			}
			blocked("task_open_subtasks")
			if _, err := r.Update(ctx, actor, "Task", child.ID, records.Change{Version: child.Version, Values: values{"status": target.status}}); err != nil {
				t.Fatal(err)
			}
			// A closed child can still be outside the proposed parent deadline.
			cmd.Values = values{"due": "2026-03-04T10:00:00Z"}
			blocked("task_parent")
			cmd.Values = nil
			if _, err := r.Transition(ctx, actor, ref, cmd, true); err != nil {
				t.Fatal(err)
			}
			if current, err := r.Pipeline(ctx, actor, ref, 0); err != nil || current.Version != state.Version || current.Stage != "new" || len(current.History) != 1 {
				t.Fatal("blocked or previewed transition persisted", current, err)
			}
			if task, err := r.Get(ctx, actor, "Task", root.ID); err != nil || task.Values["status"] != "open" || task.Values["deadline"] != nil {
				t.Fatal("root changed before commit", task, err)
			}
			if _, err := r.Transition(ctx, actor, ref, cmd, false); err != nil {
				t.Fatal(err)
			}
			if task, err := r.Get(ctx, actor, "Task", root.ID); err != nil || task.Values["status"] != target.status {
				t.Fatal(task, err)
			}
		})
	}
}

func TestTaskCRMRootWithoutReopenTransition(t *testing.T) {
	ctx := t.Context()
	spec := strings.Replace(scheduledDeal, `,{"from":"won","to":"new"}`, "", 1)
	r, _, p := aclRecordFixture(t, pipelineFiles(spec))
	deal := fCreate(t, r, p, "Deal", map[string]any{"name": "Session"})
	page, err := r.TaskWorkspace(ctx, p, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	root := page.Items[0]
	complete := tasks.Edit{ID: root.ID, Version: root.Version, Values: map[string]any{"status": "completed"}}
	page, err = r.TaskPlan(ctx, p, []tasks.Edit{complete}, false)
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	completed := page.Items[0]
	reopen := tasks.Edit{ID: root.ID, Version: completed.Version, Values: map[string]any{"status": "open"}}
	actor := discussionMember(t, r, p, "reviewer@example.com")
	role := fCreate(t, r, p, "Role", map[string]any{"key": "reviewer", "name": "Reviewer", "users": []any{map[string]any{"id": actor.SubjectID}}})
	grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "all"}}
	if err := r.publishACL(ctx, p, "Task", records.ObjectACL{Grants: grants}); err != nil {
		t.Fatal(err)
	}
	if err := r.publishACL(ctx, p, "Deal", records.ObjectACL{Grants: grants[:1]}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.TaskPlan(ctx, actor, []tasks.Edit{reopen}, false); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("expected access denial for a read-only deal", err)
	}
	if err := r.publishACL(ctx, p, "Deal", records.ObjectACL{Grants: grants}); err != nil {
		t.Fatal(err)
	}
	_, err = r.TaskPlan(ctx, actor, []tasks.Edit{reopen}, false)
	problem := recordhttp.Failure(err)
	if problem.Status != 400 || len(problem.Issues) != 1 {
		t.Fatalf("expected a pipeline reopen issue, got %+v", problem)
	}
	issue := problem.Issues[0]
	if issue.Object != "Task" || issue.ID != root.ID || issue.Field != "status" || issue.Code != "task_pipeline_reopen" {
		t.Fatal(issue)
	}
	if row, err := r.Get(ctx, p, "Task", root.ID); err != nil || row.Version != completed.Version || row.Values["status"] != "completed" {
		t.Fatal(row, err)
	}
	if row, err := r.Get(ctx, p, "Deal", deal.ID); err != nil || row.Values["stage"] != "won" {
		t.Fatal(row, err)
	}
}

func TestTaskCRMRootWithoutBindings(t *testing.T) {
	ctx := t.Context()
	type values = map[string]any
	r, _, actor := recordFixture(t, pipelineFiles(`{"settings":{"tasksEnabled":true}}`))
	deal := fCreate(t, r, actor, "Deal", values{"name": "Session"})
	query := tasks.Query{Scope: "context", Object: "Deal", ID: deal.ID}
	read := func() records.Row {
		t.Helper()
		page, err := r.TaskWorkspace(ctx, actor, query)
		if err != nil || len(page.Items) != 1 || page.Items[0].Values["isCrmRoot"] != true {
			t.Fatal("expected a single CRM root", page, err)
		}
		return page.Items[0]
	}
	root := read()
	independent := values{
		"status": "completed", "priority": "high", "deadline": "2026-03-03T00:00:00Z",
		"start": "2026-03-01T00:00:00Z", "end": "2026-03-02T00:00:00Z", "allDay": true,
	}
	if _, err := r.Update(ctx, actor, "Task", root.ID, records.Change{Version: root.Version, Values: independent}); err != nil {
		t.Fatal(err)
	}
	// No bound field was edited, so the owner's version is still current.
	if _, err := r.Update(ctx, actor, "Deal", deal.ID, records.Change{Version: deal.Version, Values: values{"name": "Mix"}}); err != nil {
		t.Fatal(err)
	}
	updated := read()
	if updated.ID != root.ID || updated.Values["name"] != "Mix" {
		t.Fatal(updated)
	}
	for field, expected := range independent {
		if updated.Values[field] != expected {
			t.Fatal("overwritten unbound task field", field, updated)
		}
	}
}

func TestTaskCRMRootPartialBindings(t *testing.T) {
	ctx := t.Context()
	type values = map[string]any
	spec := `{"settings":{"tasksEnabled":true,"titleField":"caption","taskDeadlineField":"due","priorityEnabled":true,"priorityField":"rank"},
		"fields":{"caption":{"type":"short_text"},"due":{"type":"datetime"},
			"rank":{"type":"enum","settings":{"optionSource":{"kind":"catalog","catalogId":"` + metadata.FieldCatalogID("Task", "priority") + `"}}}}}`
	r, _, actor := recordFixture(t, pipelineFiles(spec))
	const due = "2026-03-02T11:00:00Z"
	const later = "2026-03-03T11:00:00Z"
	deal := fCreate(t, r, actor, "Deal", values{"name": "Fixed", "caption": "Session", "due": due, "rank": "high"})
	page, err := r.TaskWorkspace(ctx, actor, tasks.Query{Scope: "context", Object: "Deal", ID: deal.ID})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	task := page.Items[0]
	if task.Values["name"] != "Session" || task.Values["priority"] != "high" || task.Values["deadline"] != due {
		t.Fatal(task)
	}
	if _, err := r.Update(ctx, actor, "Task", task.ID, records.Change{Version: task.Version, Values: values{
		"name": "Mix", "priority": "medium", "deadline": later, "status": "cancelled",
	}}); err != nil {
		t.Fatal(err)
	}
	row, err := r.Get(ctx, actor, "Deal", deal.ID)
	if err != nil || row.Values["caption"] != "Mix" || row.Values["name"] != "Fixed" || row.Values["rank"] != "medium" || row.Values["due"] != later {
		t.Fatal(row, err)
	}
	if _, err := r.Update(ctx, actor, "Deal", deal.ID, records.Change{Version: row.Version, Values: values{"rank": "normal", "due": nil}}); err != nil {
		t.Fatal(err)
	}
	updated, err := r.Get(ctx, actor, "Task", task.ID)
	if err != nil || updated.Values["priority"] != "normal" || updated.Values["deadline"] != nil || updated.Values["status"] != "cancelled" {
		t.Fatal(updated, err)
	}
}

func TestTaskCRMRootAfterEnablingTasks(t *testing.T) {
	ctx := t.Context()
	type values = map[string]any
	const spec = `{"fields":{"stage":{"type":"enum","settings":{"options":["new","won","lost"]}},"memo":{"type":"short_text"}},
		"settings":{"tasksEnabled":false,"pipeline":{"field":"stage","stages":[{"key":"new","kind":"start"},{"key":"won","kind":"success"},{"key":"lost","kind":"failure"}],
		"transitions":[{"from":"new","to":"won"},{"from":"new","to":"lost"},{"from":"won","to":"new"},{"from":"lost","to":"new"}]}}}`
	prior, pool, actor := recordFixture(t, pipelineFiles(spec))
	deal := fCreate(t, prior, actor, "Deal", values{"name": "Session"})
	source := records.Ref{Object: "Deal", ID: deal.ID}
	linked := fCreate(t, prior, actor, "Task", values{"name": "Invoice"})
	if err := prior.TaskContext(ctx, actor, linked.ID, linked.Version, source, false); err != nil {
		t.Fatal(err)
	}
	active, err := metadata.Load(resources.Factory(), pipelineFiles(strings.Replace(spec, `"tasksEnabled":false`, `"tasksEnabled":true`, 1)))
	if err != nil {
		t.Fatal(err)
	}
	db := &Service{sessionPool: pool}
	if err = db.PublishCatalog(ctx, active, false); err != nil {
		t.Fatal(err)
	}
	repo := db.Records(func() *metadata.Catalog { return active })
	if _, err = repo.Update(ctx, actor, "Deal", deal.ID, records.Change{Version: deal.Version, Values: values{"memo": "Note"}}); err != nil {
		t.Fatal(err)
	}
	page, err := repo.TaskWorkspace(ctx, actor, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID == linked.ID || page.Items[0].Values["name"] != "Session" {
		t.Fatal("expected a separate root on first edit", page, err)
	}
	task := page.Items[0]
	if _, err := repo.Update(ctx, actor, "Task", task.ID, records.Change{Version: task.Version, Values: values{"status": "completed"}}); err != nil {
		t.Fatal(err)
	}
	state, err := repo.Pipeline(ctx, actor, source, 0)
	if err != nil || state.Stage != "won" {
		t.Fatal(state, err)
	}
	if _, err := repo.Transition(ctx, actor, source, pipelines.Command{Version: state.Version, ModelRevision: state.ModelRevision, To: "new"}, false); err != nil {
		t.Fatal(err)
	}
	root, err := repo.Get(ctx, actor, "Task", task.ID)
	if err != nil || root.Values["status"] != "open" {
		t.Fatal(root, err)
	}
	other, err := repo.Get(ctx, actor, "Task", linked.ID)
	if err != nil || other.Values["name"] != "Invoice" || other.Values["isCrmRoot"] == true {
		t.Fatal("ordinary task was promoted", other, err)
	}
}

func TestTaskCRMRootTrashedOwner(t *testing.T) {
	ctx := t.Context()
	type values = map[string]any
	repo, pool, actor := recordFixture(t, pipelineFiles(`{"settings":{"tasksEnabled":true}}`))
	deal := fCreate(t, repo, actor, "Deal", values{"name": "Session"})
	page, err := repo.TaskWorkspace(ctx, actor, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	task := page.Items[0]
	// Reproduce a deletion made before roots were included in the cascade.
	mark := func(root bool) {
		t.Helper()
		tag, err := pool.Exec(ctx, "UPDATE "+taskContexts+" SET crm_root=$1 WHERE task_id=$2 AND context_id=$3", root, task.ID, deal.ID)
		if err != nil || tag.RowsAffected() != 1 {
			t.Fatal("expected an existing ownership edge", err)
		}
	}
	mark(false)
	if err = repo.Delete(ctx, actor, "Deal", deal.ID, deal.Version); err != nil {
		t.Fatal(err)
	}
	mark(true)
	if _, err = repo.Update(ctx, actor, "Task", task.ID, records.Change{Version: task.Version, Values: values{"name": "Mix"}}); err != nil {
		t.Fatal(err)
	}
	if _, err = repo.Get(ctx, actor, "Deal", deal.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("trashed record reappeared", err)
	}
}

func TestTaskCRMRootBindingAccess(t *testing.T) {
	ctx := t.Context()
	type values = map[string]any
	repo, _, admin := aclRecordFixture(t, pipelineFiles(`{"settings":{"tasksEnabled":true,"taskDeadlineField":"due"},
		"fields":{"due":{"type":"datetime"},"memo":{"type":"short_text"}}}`))
	actor := discussionMember(t, repo, admin, "reviewer@example.com")
	role := fCreate(t, repo.RecordRepository, admin, "Role", values{"key": "reviewer", "name": "Reviewer", "users": []any{values{"id": actor.SubjectID}}})
	const due = "2026-03-02T11:00:00Z"
	deal := fCreate(t, repo.RecordRepository, admin, "Deal", values{"name": "Session", "due": due})
	page, err := repo.TaskWorkspace(ctx, admin, tasks.Query{Scope: "context", Object: "Deal", ID: deal.ID})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	task := page.Items[0]
	for object, field := range map[string]string{"Task": "name", "Deal": "due"} {
		acl := records.ObjectACL{Grants: []records.RoleGrant{
			{RoleID: role.ID, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{field: metadata.AccessNone}},
			{RoleID: role.ID, Action: "update", Scope: "all"},
		}}
		if err := repo.publishACL(ctx, admin, object, acl); err != nil {
			t.Fatal(err)
		}
	}
	// Editing unrelated fields must not require access to hidden bindings.
	saved, err := repo.Update(ctx, actor, "Deal", deal.ID, records.Change{Version: deal.Version, Values: values{"memo": "Note"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = repo.Update(ctx, actor, "Deal", deal.ID, records.Change{Version: saved.Version, Values: values{"name": "Changed"}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("mirrored into a hidden task field", err)
	}
	if _, err = repo.Update(ctx, actor, "Task", task.ID, records.Change{Version: task.Version, Values: values{"deadline": nil}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("mirrored into a hidden owner field", err)
	}
	owner, err := repo.Get(ctx, admin, "Deal", deal.ID)
	if err != nil || owner.Version != saved.Version || owner.Values["name"] != "Session" || owner.Values["due"] != due {
		t.Fatal(owner, err)
	}
	root, err := repo.Get(ctx, admin, "Task", task.ID)
	if err != nil || root.Version != task.Version || root.Values["name"] != "Session" || root.Values["deadline"] != due {
		t.Fatal(root, err)
	}
}

func TestTaskCRMRootLifecycle(t *testing.T) {
	ctx := t.Context()
	r, _, actor := recordFixture(t, pipelineFiles(scheduledDeal))
	type values = map[string]any
	deal := fCreate(t, r, actor, "Deal", values{"name": "Session", "due": "2026-03-02T10:00:00Z"})
	query := tasks.Query{Scope: "context", Object: "Deal", ID: deal.ID}
	page, err := r.TaskWorkspace(ctx, actor, query)
	if err != nil || len(page.Items) != 1 || page.Items[0].Values["isCrmRoot"] != true {
		t.Fatal("expected a CRM root", page, err)
	}
	root := page.Items[0]
	create := func(data values) records.Row {
		t.Helper()
		return fCreate(t, r, actor, "Task", data)
	}
	linked := create(values{"name": "Invoice"})
	if err := r.TaskContext(ctx, actor, linked.ID, linked.Version, records.Ref{Object: "Deal", ID: deal.ID}, false); err != nil {
		t.Fatal(err)
	}
	linkedChild := create(values{"name": "Send invoice", "parentTaskId": linked.ID})
	blocker := create(values{"name": "Record vocals"})
	peer := create(values{"name": "Artwork"})
	child := create(values{"name": "Mix", "parentTaskId": root.ID, "predecessors": []any{values{"id": blocker.ID}}})
	leaf := create(values{"name": "Export", "parentTaskId": child.ID, "relatedTasks": []any{values{"id": peer.ID}}})
	removed := create(values{"name": "Old take", "parentTaskId": root.ID})
	if err := r.Delete(ctx, actor, "Task", removed.ID, removed.Version); err != nil {
		t.Fatal(err)
	}
	read := func(id string) records.Row {
		t.Helper()
		row, err := r.Get(ctx, actor, "Task", id)
		if err != nil {
			t.Fatal("expected active task", id, err)
		}
		return row
	}
	preview := func(action string, version int64) {
		t.Helper()
		impact, err := r.PreviewLifecycle(ctx, actor, "Deal", deal.ID, action, version)
		if err != nil || impact.Total != 4 || impact.Counts["Deal"] != 1 || impact.Counts["Task"] != 3 {
			t.Fatal(action, impact, err)
		}
	}
	checkLink := func(items any, target string) {
		t.Helper()
		links, ok := items.([]any)
		if !ok || len(links) != 1 || links[0].(values)["id"] != target {
			t.Fatal("expected link to", target, items)
		}
	}
	// A context link alone does not give a task ownership of its children.
	var issue *records.FieldError
	if err := r.Delete(ctx, actor, "Task", linked.ID, read(linked.ID).Version); !errors.As(err, &issue) || issue.Code != "task_parent" {
		t.Fatal("ordinary parent deletion must still respect active children", err)
	}
	for _, action := range []string{"delete", "archive"} {
		preview(action, deal.Version)
		if action == "delete" {
			err = r.Delete(ctx, actor, "Deal", deal.ID, deal.Version)
		} else {
			err = r.Archive(ctx, actor, "Deal", deal.ID, deal.Version)
		}
		if err != nil {
			t.Fatal(action, err)
		}
		for _, id := range []string{root.ID, child.ID, leaf.ID} {
			if _, err := r.GetTrash(ctx, actor, "Task", id); err != nil {
				t.Fatal(action, "missing task in trash", id, err)
			}
		}
		read(linked.ID)
		read(linkedChild.ID)
		read(blocker.ID)
		if refs := read(peer.ID).Values["relatedTasks"].([]any); len(refs) != 0 {
			t.Fatal("trashed task is still visible through its peer", refs)
		}
		trash, err := r.GetTrash(ctx, actor, "Deal", deal.ID)
		if err != nil {
			t.Fatal(err)
		}
		preview("restore", trash.Version)
		deal, err = r.Restore(ctx, actor, "Deal", deal.ID, trash.Version)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := r.GetTrash(ctx, actor, "Task", removed.ID); err != nil {
			t.Fatal("revived independently deleted subtask", err)
		}
		page, err := r.TaskWorkspace(ctx, actor, query)
		if err != nil || len(page.Items) != 2 || read(root.ID).Values["isCrmRoot"] != true {
			t.Fatal("CRM links after restore", page, err)
		}
		mix, export := read(child.ID), read(leaf.ID)
		if mix.Values["parentTaskId"] != root.ID || export.Values["parentTaskId"] != child.ID {
			t.Fatal("lost task hierarchy", mix, export)
		}
		checkLink(mix.Values["predecessors"], blocker.ID)
		checkLink(export.Values["relatedTasks"], peer.ID)
		checkLink(read(peer.ID).Values["relatedTasks"], leaf.ID)
		// A surviving peer records a link disappearing and reappearing, without
		// a lifecycle transition of its own.
		history, err := r.History(ctx, actor, records.Ref{Object: "Task", ID: peer.ID}, records.HistoryQuery{
			Field: "relatedTasks", Action: "update", Limit: 2,
		})
		if err != nil || len(history.Items) != 2 {
			t.Fatal("peer history", history, err)
		}
		checkLink(history.Items[1].Before["relatedTasks"], leaf.ID)
		checkLink(history.Items[0].After["relatedTasks"], leaf.ID)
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
	events, err := r.Calendar(ctx, actor, presentation.Calendar{From: "2026-01-02", To: "2026-01-03", TimeZone: "UTC", Sources: []presentation.Source{{Object: "Deal", StartField: "startTime", EndField: "endTime", DurationField: "seconds", PreferRoot: true}}})
	if err != nil || len(events.Items) != 0 {
		t.Fatal(events, err)
	}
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

func TestTaskCRMRootComputedEndClearingDuration(t *testing.T) {
	ctx := t.Context()
	r, _, actor := recordFixture(t, pipelineFiles(scheduledDeal))
	source := fCreate(t, r, actor, "Deal", map[string]any{"name": "Studio", "startTime": "2026-01-02T18:00:00+03:00", "seconds": 3600})
	page, err := r.TaskWorkspace(ctx, actor, tasks.Query{Scope: "root", Object: "Deal", ID: source.ID})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	task := page.Items[0]
	if _, err = r.Update(ctx, actor, "Task", task.ID, records.Change{Version: task.Version, Values: map[string]any{"duration": nil}}); err != nil {
		t.Fatal(err)
	}
	row, err := r.Get(ctx, actor, "Deal", source.ID)
	if err != nil || row.Values["seconds"] != nil || row.Values["endTime"] != "2026-01-02T16:00:00Z" {
		t.Fatal(row, err)
	}
}

func TestTaskCRMRootUpgradeBindings(t *testing.T) {
	ctx := t.Context()
	const prior = `{"settings":{"tasksEnabled":true},"fields":{"due":{"type":"datetime"}}}`
	r, pool, actor := recordFixture(t, pipelineFiles(prior))
	const deadline = "2026-01-02T16:00:00Z"
	source := fCreate(t, r, actor, "Deal", map[string]any{"name": "Studio", "due": "2026-01-03T16:00:00Z"})
	page, err := r.TaskWorkspace(ctx, actor, tasks.Query{Scope: "root", Object: "Deal", ID: source.ID})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	task := page.Items[0]
	if _, err = r.Update(ctx, actor, "Task", task.ID, records.Change{Version: task.Version, Values: map[string]any{"deadline": deadline}}); err != nil {
		t.Fatal(err)
	}
	next, err := metadata.Load(resources.Factory(), pipelineFiles(strings.Replace(prior, `"tasksEnabled":true`, `"tasksEnabled":true,"taskDeadlineField":"due"`, 1)))
	if err != nil {
		t.Fatal(err)
	}
	db := &Service{sessionPool: pool}
	db.PrepareRecordModel(r.snapshot())
	if err = db.PublishObjectDefinitions(ctx, next, r.snapshot().Digest(), actor); !errors.Is(err, records.ErrConflict) {
		t.Fatalf("contradictory deadline: %v", err)
	}
	if _, err = r.Update(ctx, actor, "Deal", source.ID, records.Change{Version: source.Version, Values: map[string]any{"due": nil}}); err != nil {
		t.Fatal(err)
	}
	if err = db.PublishObjectDefinitions(ctx, next, r.snapshot().Digest(), actor); err != nil {
		t.Fatal(err)
	}
	db.PrepareRecordModel(next)
	after := db.Records(func() *metadata.Catalog { return next })
	row, err := after.Get(ctx, actor, "Deal", source.ID)
	if err != nil || row.Values["due"] != deadline {
		t.Fatal(row, err)
	}
}

func TestTaskCRMRootRejectUnrepresentableEnd(t *testing.T) {
	ctx := t.Context()
	spec := strings.ReplaceAll(scheduledDeal, `"scheduleEndField":"endTime",`, "")
	r, _, actor := recordFixture(t, pipelineFiles(spec))
	source := fCreate(t, r, actor, "Deal", map[string]any{"name": "Studio", "startTime": "2026-01-02T15:00:00Z"})
	page, err := r.TaskWorkspace(ctx, actor, tasks.Query{Scope: "root", Object: "Deal", ID: source.ID})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	task := page.Items[0]
	if _, err = r.Update(ctx, actor, "Task", task.ID, records.Change{Version: task.Version, Values: map[string]any{"end": "2026-01-02T16:00:00Z", "deadline": "2026-01-02T17:00:00Z"}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
	for _, ref := range []records.Ref{{Object: "Deal", ID: source.ID}, {Object: "Task", ID: task.ID}} {
		row, err := r.Get(ctx, actor, ref.Object, ref.ID)
		if err != nil || row.Version != 1 || row.Values["end"] != nil || row.Values["due"] != nil {
			t.Fatal(row, err)
		}
	}
}

func TestTaskCRMRootReenableSameBindings(t *testing.T) {
	ctx := t.Context()
	const active = `{"settings":{"tasksEnabled":true,"calendarEnabled":true,"taskDeadlineField":"due","scheduleStartField":"starts","scheduleDurationField":"seconds","scheduleEndField":"ends"},"fields":{"due":{"type":"datetime"},"starts":{"type":"datetime"},"seconds":{"type":"duration"},"ends":{"type":"datetime"}}}`
	r, pool, actor := recordFixture(t, pipelineFiles(active))
	const original = "2026-01-02T16:00:00Z"
	source := fCreate(t, r, actor, "Deal", map[string]any{"name": "Studio", "due": original})
	on := r.snapshot()
	off, err := metadata.Load(resources.Factory(), pipelineFiles(strings.Replace(active, `"tasksEnabled":true`, `"tasksEnabled":false`, 1)))
	if err != nil {
		t.Fatal(err)
	}
	db := &Service{sessionPool: pool}
	db.PrepareRecordModel(on)
	if err = db.PublishObjectDefinitions(ctx, off, on.Digest(), actor); err != nil {
		t.Fatal(err)
	}
	db.PrepareRecordModel(off)
	paused := db.Records(func() *metadata.Catalog { return off })
	changed, err := paused.Update(ctx, actor, "Deal", source.ID, records.Change{Version: source.Version, Values: map[string]any{"due": "2026-01-03T16:00:00Z"}})
	if err != nil {
		t.Fatal(err)
	}
	if err = db.PublishObjectDefinitions(ctx, on, off.Digest(), actor); !errors.Is(err, records.ErrConflict) {
		t.Fatalf("unexpected activation: %v", err)
	}
	if _, err = paused.Update(ctx, actor, "Deal", source.ID, records.Change{Version: changed.Version, Values: map[string]any{"due": nil, "starts": "2026-01-02T13:00:00Z", "seconds": 3600}}); err != nil {
		t.Fatal(err)
	}
	if err = db.PublishObjectDefinitions(ctx, on, off.Digest(), actor); err != nil {
		t.Fatal(err)
	}
	db.PrepareRecordModel(on)
	row, err := r.Get(ctx, actor, "Deal", source.ID)
	if err != nil || row.Values["due"] != original {
		t.Fatal(row, err)
	}
	page, err := r.TaskWorkspace(ctx, actor, tasks.Query{Scope: "root", Object: "Deal", ID: source.ID})
	if err != nil || len(page.Items) != 1 || page.Items[0].Values["end"] != "2026-01-02T14:00:00Z" || row.Values["ends"] != nil {
		t.Fatal(page, err)
	}
}

func TestTaskCRMRootCalendarAccess(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, pipelineFiles(scheduledDeal))
	actor := discussionMember(t, r, admin, "calendar@example.com")
	role := fCreate(t, r.RecordRepository, admin, "Role", map[string]any{"key": "viewer", "name": "Viewer", "users": []any{map[string]any{"id": actor.SubjectID}}})
	acl := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}
	for range 2 {
		fCreate(t, r.RecordRepository, admin, "Deal", map[string]any{"name": "Session", "startTime": "2026-01-02T15:00:00Z", "endTime": "2026-01-02T16:00:00Z"})
	}
	if err := r.publishACL(ctx, admin, "Deal", acl); err != nil {
		t.Fatal(err)
	}
	for _, visible := range []bool{false, true, false} {
		grants := records.ObjectACL{Grants: []records.RoleGrant{}}
		if visible {
			grants = acl
		}
		if err := r.publishACL(ctx, admin, "Task", grants); err != nil {
			t.Fatal(err)
		}
		c := presentation.Calendar{From: "2026-01-02", To: "2026-01-03", TimeZone: "UTC", Sources: []presentation.Source{{Object: "Deal", StartField: "startTime", EndField: "endTime", PreferRoot: true, Query: records.Query{Limit: 1}}}}
		for i := range 2 {
			page, err := r.Calendar(ctx, actor, c)
			if err != nil || (len(page.Items) == 0) != visible || (page.Sources[0].NextCursor != "") != (i == 0) {
				t.Fatal(visible, page, err)
			}
			c.Sources[0].Query.Cursor = page.Sources[0].NextCursor
		}
	}
}
