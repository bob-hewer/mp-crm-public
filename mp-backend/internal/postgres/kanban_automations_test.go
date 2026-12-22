package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

const prepareDeal = `{"label":"Prepare deal","object":"Deal","scope":"record","trigger":{"pipeline":true},"start":"prepare","nodes":{
 "prepare":{"kind":"command","commands":[{"op":"update","object":"Deal","id":{"ref":"context.id"},"version":{"ref":"context.version"},"values":{"amount":{"literal":10}}}]}}}`

func columnWorkflowFixture(t *testing.T, columns string) *workflowFixture {
	t.Helper()
	r, pool, p := recordFixture(t, pipelineFiles(columns))
	q, err := (&Service{sessionPool: pool}).OpenJobs(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	return &workflowFixture{t, r, pool, p, q}
}

func TestKanbanPrepareCreation(t *testing.T) {
	f := columnWorkflowFixture(t, strings.Replace(orderColumns, `"key":"waiting"`, `"key":"waiting","entryAutomations":[{"key":"prepare","phase":"before"}]`, 1))
	f.publish("prepare", prepareDeal)
	cmd := records.Change{Values: map[string]any{"name": "Order", "status": "waiting"}}
	row, err := f.Create(t.Context(), f.admin, "Deal", cmd)
	if err != nil || row.Version != 1 || row.Values["amount"] != int64(10) {
		t.Fatal("entry condition must see the prepared amount", row, err)
	}
}

const notifyDeal = `{"label":"Moved","object":"Deal","scope":"record","trigger":{"pipeline":true},"start":"notify","nodes":{
 "notify":{"kind":"command","commands":[{"op":"update","object":"Deal","id":{"ref":"context.id"},"version":{"ref":"context.version"},"values":{"name":{"ref":"context.to"}}}]}}}`

func TestKanbanCommittedEntryOnce(t *testing.T) {
	ctx := t.Context()
	f := columnWorkflowFixture(t, strings.Replace(orderColumns, `"key":"waiting"`, `"key":"waiting","required":["amount"],"entryAutomations":[{"key":"prepare","phase":"before"},{"key":"notify","phase":"after"}]`, 1))
	f.publish("prepare", strings.Replace(prepareDeal, `"pipeline":true`, `"pipeline":true,"events":["update"],"fields":["status"]`, 1))
	f.publish("notify", notifyDeal)
	var wakes int
	r := f.WithWorkflowWake(func() { wakes++ })
	row := fCreate(t, r, f.admin, "Deal", map[string]any{"name": "Order", "status": "new"})
	ref := records.Ref{Object: "Deal", ID: row.ID}
	edit := records.Node{Object: "Deal", ID: row.ID, Version: row.Version, Values: map[string]any{"status": "waiting"}}
	check := func(want int) {
		t.Helper()
		runs, err := f.WorkflowRuns(ctx, f.admin, "", "", 10)
		if err != nil || len(runs.Items) != want || wakes != want {
			t.Fatal("unexpected committed starts", runs, wakes, err)
		}
		for _, run := range runs.Items {
			if run.Process != "notify" {
				t.Fatal("preparation launched twice", run)
			}
		}
	}
	for _, fields := range []map[records.Ref]map[string]any{nil, {ref: edit.Values}} {
		if _, err := r.ValidateEdits(ctx, f.admin, edit, nil, fields); err != nil {
			t.Fatal("preview failed", err)
		}
	}
	check(0)
	cmd := records.ReplayCommand{Key: "enter", Object: "Deal", Action: "update", ReadRequired: true}
	cancel := true
	execute := func(repo records.Repository, _ *metadata.Catalog) (records.MutationResponse, error) {
		updated, err := repo.Update(ctx, f.admin, "Deal", row.ID, records.Change{Version: edit.Version, Values: edit.Values})
		if err != nil {
			return records.MutationResponse{}, err
		}
		if cancel {
			return records.MutationResponse{}, context.Canceled
		}
		raw, err := json.Marshal(updated)
		return records.MutationResponse{Status: 200, Body: raw}, err
	}
	if _, err := r.Replay(ctx, f.admin, cmd, execute); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	check(0)
	if got, err := r.Get(ctx, f.admin, "Deal", row.ID); err != nil || got.Version != 1 || got.Values["status"] != "new" || got.Values["amount"] != nil {
		t.Fatal("rollback", got, err)
	}
	cancel = false
	for range 2 {
		if _, err := r.Replay(ctx, f.admin, cmd, execute); err != nil {
			t.Fatal(err)
		}
		check(1)
	}
	f.drain()
	if got, err := r.Get(ctx, f.admin, "Deal", row.ID); err != nil || got.Version != 3 || got.Values["name"] != "waiting" || got.Values["amount"] != int64(10) {
		t.Fatal("worker did not receive committed context", got, err)
	}
}

func TestKanbanTaskAutomations(t *testing.T) {
	ctx := t.Context()
	f := columnWorkflowFixture(t, orderColumns)
	r, p := f.RecordRepository, f.admin
	type values = map[string]any
	board := fCreate(t, r, p, "TaskBoard", values{"name": "Team"})
	first := fCreate(t, r, p, "TaskStage", values{"name": "Start", "boardId": board.ID, "position": 10})
	review := fCreate(t, r, p, "TaskStage", values{"name": "Review", "boardId": board.ID, "position": 20})
	f.publish("prepare", strings.NewReplacer(`"Deal"`, `"Task"`, `"amount":{"literal":10}`, `"name":{"literal":"Prepared"}`).Replace(prepareDeal))
	f.publish("notify", `{"label":"Notify","object":"Task","scope":"record","trigger":{"pipeline":true},"start":"done","nodes":{"done":{"kind":"end"}}}`)
	policy := records.KanbanCapabilities{EntryAutomations: true, ExitAutomations: true}
	db := &Service{sessionPool: f.pool}
	db.ConfigureKanban(policy)
	all := db.Records(r.snapshot)
	rules := &records.ColumnRules{EntryAutomations: json.RawMessage(`[{"key":"prepare","phase":"before"}]`), ExitAutomations: json.RawMessage(`[{"key":"notify","phase":"after"}]`)}
	if _, err := all.Update(ctx, p, "TaskStage", review.ID, records.Change{Version: 1, Values: values{}, ColumnRules: rules}); err != nil {
		t.Fatal("configure", err)
	}
	if got, err := r.Get(ctx, p, "TaskStage", review.ID); err != nil || got.ColumnRules == nil || got.ColumnRules.EntryAutomations == nil || got.ColumnRules.ExitAutomations != nil {
		t.Fatal("default visibility", got.ColumnRules, err)
	}
	row := fCreate(t, r, p, "Task", values{"name": "Start", "boardId": board.ID, "stageId": first.ID})
	edit := tasks.Edit{ID: row.ID, Version: row.Version, Values: values{"stageId": review.ID}}
	if _, err := all.TaskPlan(ctx, p, []tasks.Edit{edit}, true); err != nil {
		t.Fatal("preview", err)
	}
	if current, err := r.Get(ctx, p, "Task", row.ID); err != nil || current.Version != 1 || current.Values["name"] != "Start" {
		t.Fatal("preview wrote task", current, err)
	}
	update := func(repo *RecordRepository, fields values, name string, starts int) {
		t.Helper()
		var err error
		row, err = repo.Update(ctx, p, "Task", row.ID, records.Change{Version: row.Version, Values: fields})
		if err != nil || row.Values["name"] != name {
			t.Fatal("preparation", row, err)
		}
		page, err := r.WorkflowRuns(ctx, p, "notify", "", 10)
		if err != nil || len(page.Items) != starts {
			t.Fatal("exit launches", page, err)
		}
	}
	update(r, edit.Values, "Prepared", 0)
	update(all, values{"position": 30, "stageId": review.ID, "name": "Checked"}, "Checked", 0)
	update(r, values{"stageId": first.ID}, "Checked", 0)
	db = &Service{sessionPool: f.pool}
	db.ConfigureKanban(records.KanbanCapabilities{})
	off := db.Records(r.snapshot)
	if err := off.DeleteWorkflow(ctx, p, "notify", 1, 1); !errors.Is(err, records.ErrInUse) {
		t.Fatal("deleted suspended task process", err)
	}
	if _, err := off.Update(ctx, p, "TaskStage", review.ID, records.Change{Version: 2, Values: values{"name": "Review again"}}); err != nil {
		t.Fatal("rename", err)
	}
	if _, err := off.Update(ctx, p, "TaskStage", review.ID, records.Change{Version: 3, Values: values{}, ColumnRules: &records.ColumnRules{ExitAutomations: json.RawMessage(`[]`)}}); !errors.Is(err, records.ErrConflict) {
		t.Fatal("stale UI cleared disabled exit", err)
	}
	update(off, edit.Values, "Checked", 0)
	update(all, values{"stageId": first.ID}, "Checked", 1)
	update(all, edit.Values, "Prepared", 1)
	update(all, values{"name": "Reviewed"}, "Reviewed", 1)
	update(all, values{"stageId": first.ID}, "Reviewed", 2)
	update(all, edit.Values, "Prepared", 2)
	graph, err := records.NewGraph(all.snapshot(), "Task", row)
	if err != nil {
		t.Fatal(err)
	}
	unlink := func(stage string, version int64, launches int) {
		t.Helper()
		if err := graph.EditMembership(graph.Root().Ref(), "stage", records.Ref{Object: "TaskStage", ID: stage}, false); err != nil {
			t.Fatal(err)
		}
		got, err := all.WriteGraph(ctx, p, graph)
		if err != nil || got[graph.Root().Ref()].Version != version {
			t.Fatal("unlink", got, err)
		}
		page, err := all.WorkflowRuns(ctx, p, "notify", "", 10)
		if err != nil || len(page.Items) != launches {
			t.Fatal("exit launches", page, err)
		}
	}
	unlink(first.ID, row.Version, 2)
	unlink(review.ID, row.Version+1, 3)
	f.drain()
}

func TestKanbanRejectUnsafePreparation(t *testing.T) {
	ctx := t.Context()
	f := columnWorkflowFixture(t, strings.Replace(orderColumns, `"key":"waiting"`, `"key":"waiting","entryAutomations":[{"key":"prepare","phase":"before"}]`, 1))
	f.publish("prepare", prepareDeal)
	f.publish("pause", `{"label":"Pause","object":"Deal","scope":"record","trigger":{"pipeline":true},"start":"wait","nodes":{"wait":{"kind":"wait","seconds":2,"next":"end"},"end":{"kind":"end"}}}`)
	list, err := f.WorkflowDrafts(ctx, f.admin, "", 20)
	if err != nil || len(list.Items) != 2 {
		t.Fatal("workflows", list, err)
	}
	if list.Items[0].BeforeSave || !list.Items[1].BeforeSave {
		t.Fatal("expected only current-record update eligible", list)
	}
	row := fCreate(t, f.RecordRepository, f.admin, "Deal", map[string]any{"name": "Deal", "status": "new"})
	f.publish("prepare", `{"label":"Changed","object":"Deal","scope":"record","trigger":{"pipeline":true},"start":"write","nodes":{"write":{"kind":"command","commands":[{"op":"create","object":"Deal","values":{"name":{"literal":"Other"}}}]}}}`)
	edit := records.Node{ID: row.ID, Object: "Deal", Version: 1, Values: map[string]any{"status": "waiting", "amount": 1}}
	if _, err := f.ValidateEdits(ctx, f.admin, edit, nil, nil); !errors.Is(err, records.ErrConflict) {
		t.Fatal("unsafe preview", err)
	}
	if _, err := f.Update(ctx, f.admin, "Deal", row.ID, records.Change{Version: 1, Values: edit.Values}); !errors.Is(err, records.ErrConflict) {
		t.Fatal("unsafe update", err)
	}
	f.drain()
	rows, err := f.List(ctx, f.admin, "Deal", records.ListOptions{Limit: 5})
	if err != nil || len(rows) != 1 || rows[0].Version != 1 || rows[0].Values["status"] != "new" {
		t.Fatal("preparation ran effects", rows, err)
	}
}

func TestKanbanPreserveSuspendedAutomations(t *testing.T) {
	ctx := t.Context()
	f := columnWorkflowFixture(t, strings.Replace(orderColumns, `"key":"waiting"`, `"key":"waiting","exitAutomations":[{"key":"notify","phase":"after"}]`, 1))
	d := f.publish("notify", notifyDeal)
	if err := f.DeleteWorkflow(ctx, f.admin, "notify", d.Revision, d.Published); !errors.Is(err, records.ErrInUse) {
		t.Fatal("removed suspended binding", err)
	}
}

func TestKanbanPipelinePhases(t *testing.T) {
	ctx := t.Context()
	columns := strings.NewReplacer(
		`"kind":"start"`, `"kind":"start","exitAutomations":[{"key":"prepare","phase":"before"}]`,
		`"kind":"normal"`, `"kind":"normal","entryAutomations":[{"key":"notify","phase":"after"}]`,
		`"to":"work"`, `"to":"work","hooks":["notify"]`,
	).Replace(pipelineDeal)
	f := columnWorkflowFixture(t, columns)
	f.publish("prepare", prepareDeal)
	f.publish("notify", strings.Replace(notifyDeal, `"pipeline":true`, `"pipeline":true,"events":["update"],"fields":["stage"]`, 1))
	row := fCreate(t, f.RecordRepository, f.admin, "Deal", map[string]any{"name": "Order"})
	ref := records.Ref{Object: "Deal", ID: row.ID}
	cmd := pipelines.Command{Version: 1, ModelRevision: f.snapshot().Digest(), To: "work"}
	if _, err := f.Transition(ctx, f.admin, ref, cmd, false); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("disabled exit prepared amount", err)
	}
	db := &Service{sessionPool: f.pool}
	db.ConfigureKanban(records.KanbanCapabilities{EntryConditions: true, EntryAutomations: true, ExitAutomations: true})
	r := db.Records(f.snapshot)
	f.publish("prepare", strings.Replace(prepareDeal, `"literal":10`, `"literal":-1`, 1))
	cmd.Values = map[string]any{"amount": 10}
	check := func(want int) {
		t.Helper()
		page, err := r.WorkflowRuns(ctx, f.admin, "", "", 10)
		if err != nil || len(page.Items) != want {
			t.Fatal("unexpected jobs", page, err)
		}
	}
	for _, preview := range []bool{true, false} {
		if _, err := r.Transition(ctx, f.admin, ref, cmd, preview); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("accepted invalid prepared value", err)
		}
		check(0)
	}
	f.publish("prepare", prepareDeal)
	cmd.Values = nil
	for _, preview := range []bool{true, false} {
		got, err := r.Transition(ctx, f.admin, ref, cmd, preview)
		if err != nil || got.Values["amount"] != int64(10) || got.Version != 2 {
			t.Fatal(got, err)
		}
		if preview {
			check(0)
		} else {
			check(1)
		}
	}
	f.drain()
	got, err := r.Get(ctx, f.admin, "Deal", row.ID)
	if err != nil || got.Values["name"] != "work" || got.Version != 3 {
		t.Fatal(got, err)
	}
}

type columnWorkflowTrace struct {
	countRecordQueries
	bindings atomic.Int64
}

func (c *columnWorkflowTrace) TraceQueryStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	if strings.HasPrefix(d.SQL, activeProcesses+" WHERE v.key=") {
		c.n.Add(1)
	}
	if strings.Contains(d.SQL, taskColumnRules) && len(d.Args) == 2 && (d.Args[0] == "entryAutomations" || d.Args[0] == "exitAutomations") {
		c.bindings.Add(1)
	}
	return ctx
}

func TestKanbanAutomationSwitchesSkipLookups(t *testing.T) {
	ctx := t.Context()
	f := columnWorkflowFixture(t, orderColumns)
	p := f.admin
	type values = map[string]any
	board := fCreate(t, f.RecordRepository, p, "TaskBoard", values{"name": "Team"})
	first := fCreate(t, f.RecordRepository, p, "TaskStage", values{"name": "Start", "boardId": board.ID})
	f.publish("run", `{"label":"Moved","object":"Task","scope":"record","trigger":{"pipeline":true,"events":["update"],"fields":["stage"]},"start":"done","nodes":{"done":{"kind":"end"}}}`)
	cfg := f.pool.Config()
	counter := new(columnWorkflowTrace)
	cfg.ConnConfig.Tracer = counter
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	repo := func(entry, exit bool) *RecordRepository {
		db := &Service{sessionPool: pool}
		db.ConfigureKanban(records.KanbanCapabilities{EntryAutomations: entry, ExitAutomations: exit})
		return db.Records(f.snapshot)
	}
	binding := json.RawMessage(`[{"key":"run","phase":"after"}]`)
	stage, err := repo(true, true).Create(ctx, p, "TaskStage", records.Change{Values: values{"name": "Review", "boardId": board.ID}, ColumnRules: &records.ColumnRules{EntryAutomations: binding, ExitAutomations: binding}})
	if err != nil {
		t.Fatal(err)
	}
	task := fCreate(t, f.RecordRepository, p, "Task", values{"name": "Task", "boardId": board.ID, "stageId": first.ID})
	for i, step := range []struct {
		entry, exit   bool
		target        string
		reads, starts int64
	}{{false, false, stage.ID, 0, 0}, {true, false, first.ID, 1, 0}, {false, true, stage.ID, 1, 0}, {false, true, first.ID, 1, 1}, {true, true, stage.ID, 2, 1}} {
		r := repo(step.entry, step.exit)
		counter.n.Store(0)
		counter.bindings.Store(0)
		task, err = r.Update(ctx, p, "Task", task.ID, records.Change{Version: task.Version, Values: values{"stageId": step.target}})
		if err != nil || counter.bindings.Load() != step.reads || counter.n.Load() != step.starts {
			t.Fatal("unexpected storage reads", step, counter.bindings.Load(), counter.n.Load(), err)
		}
		runs, err := f.WorkflowRuns(ctx, p, "run", "", 10)
		if err != nil || len(runs.Items) != i+1 {
			t.Fatal("independent trigger lost or duplicated", runs, err)
		}
	}
}

func TestKanbanPrepareHiddenRelation(t *testing.T) {
	ctx := t.Context()
	columns := strings.NewReplacer(
		`"fields":{`, `"relations":{"owner":{"targets":["User"]}},"fields":{"owner":{"type":"relation"},`,
		`"key":"waiting"`, `"key":"waiting","entryAutomations":[{"key":"assign","phase":"before"},{"key":"notify","phase":"after"}]`,
	).Replace(orderColumns)
	r, pool, admin := aclRecordFixture(t, pipelineFiles(columns))
	actor := discussionMember(t, r, admin, "column-worker@example.org")
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Editor", "key": "column_editor", "users": []any{map[string]any{"id": actor.SubjectID}}})
	if err := r.publishACL(ctx, admin, "Deal", records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all", Fields: []string{"name", "status", "amount"}},
		{RoleID: role.ID, Action: "update", Scope: "all", Fields: []string{"status"}},
	}}); err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{T: t, RecordRepository: r.RecordRepository, pool: pool, admin: admin}
	f.publish("assign", strings.Replace(prepareDeal, `"amount":{"literal":10}`, `"ownerId":{"ref":"context.actor"}`, 1))
	f.publish("notify", notifyDeal)
	row := fCreate(t, r, admin, "Deal", map[string]any{"name": "Order", "status": "new", "amount": 10})
	edit := records.Node{Object: "Deal", ID: row.ID, Version: row.Version, Values: map[string]any{"status": "waiting"}}
	deny := func(err error) {
		t.Helper()
		if !errors.Is(err, records.ErrForbidden) || len(records.ValidationIssues(err)) != 0 {
			t.Fatal("expected refusal without hidden fields", err)
		}
	}
	_, err := r.ValidateEdits(ctx, actor, edit, nil, nil)
	deny(err)
	_, err = r.Update(ctx, actor, "Deal", row.ID, records.Change{Version: 1, Values: edit.Values})
	deny(err)
	if got, err := r.Get(ctx, admin, "Deal", row.ID); err != nil || got.Version != 1 || got.Values["status"] != "new" || got.Values["ownerId"] != nil {
		t.Fatal("partial update", got, err)
	}
	if runs, err := r.WorkflowRuns(ctx, admin, "notify", "", 10); err != nil || len(runs.Items) > 0 {
		t.Fatal("started despite rejection", runs, err)
	}
}

func TestKanbanPreparedValueValidation(t *testing.T) {
	ctx := t.Context()
	columns := strings.NewReplacer(
		`"fields":{`, `"fields":{"code":{"type":"short_text","settings":{"maxLength":5}},`,
		`"key":"waiting"`, `"key":"waiting","entryAutomations":[{"key":"prepare","phase":"before"}]`,
	).Replace(orderColumns)
	f := columnWorkflowFixture(t, columns)
	f.publish("prepare", strings.Replace(prepareDeal, `"amount":{"literal":10}`, `"code":{"ref":"context.to"}`, 1))
	row := fCreate(t, f.RecordRepository, f.admin, "Deal", map[string]any{"name": "Order", "status": "new", "amount": 5})
	edit := records.Node{Object: "Deal", ID: row.ID, Version: 1, Values: map[string]any{"status": "waiting"}}
	for _, selected := range []map[records.Ref]map[string]any{nil, {records.Ref{Object: "Deal", ID: row.ID}: edit.Values}} {
		if _, err := f.ValidateEdits(ctx, f.admin, edit, nil, selected); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("preview missed prepared field", err)
		}
	}
	if _, err := f.Update(ctx, f.admin, "Deal", row.ID, records.Change{Version: 1, Values: edit.Values}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("accepted prepared code exceeding field limit", err)
	}
	if got, err := f.Get(ctx, f.admin, "Deal", row.ID); err != nil || got.Version != 1 || got.Values["code"] != nil {
		t.Fatal(got, err)
	}
}

func TestKanbanRequiredAfterPreparation(t *testing.T) {
	ctx := t.Context()
	columns := strings.Replace(requiredColumns, `"key":"paid"`, `"key":"paid","entryAutomations":[{"key":"prepare","phase":"before"}]`, 1)
	f := columnWorkflowFixture(t, columns)
	f.publish("prepare", strings.Replace(prepareDeal, `"amount":{"literal":10}`, `"balance":{"literal":null}`, 1))
	row := fCreate(t, f.RecordRepository, f.admin, "Deal", map[string]any{"name": "Order", "status": "new"})
	edit := records.Node{Object: "Deal", ID: row.ID, Version: 1, Values: map[string]any{"status": "paid", "balance": 1}}
	reject := func(err error) {
		t.Helper()
		if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Field != "balance" || issues[0].Code != "required" {
			t.Fatal("expected prepared value to be required", issues, err)
		}
	}
	for _, selected := range []map[records.Ref]map[string]any{nil, {records.Ref{Object: "Deal", ID: row.ID}: edit.Values}} {
		_, err := f.ValidateEdits(ctx, f.admin, edit, nil, selected)
		reject(err)
	}
	_, err := f.Update(ctx, f.admin, "Deal", row.ID, records.Change{Version: 1, Values: edit.Values})
	reject(err)
	if got, err := f.Get(ctx, f.admin, "Deal", row.ID); err != nil || got.Version != 1 || got.Values["status"] != "new" || got.Values["balance"] != nil {
		t.Fatal("invalid preparation moved the card", got, err)
	}
}

func TestKanbanTaskOutcomeAutomations(t *testing.T) {
	ctx := t.Context()
	f := columnWorkflowFixture(t, orderColumns)
	p := f.admin
	db := &Service{sessionPool: f.pool}
	db.ConfigureKanban(records.KanbanCapabilities{EntryAutomations: true, ExitAutomations: true, Transitions: true})
	r := db.Records(f.snapshot)
	type values = map[string]any
	board := fCreate(t, r, p, "TaskBoard", values{"name": "Delivery"})
	f.publish("prepare", strings.NewReplacer(`"Deal"`, `"Task"`, `"amount":{"literal":10}`, `"name":{"literal":"Prepared"}`).Replace(prepareDeal))
	f.publish("notify", `{"label":"Notify","object":"Task","scope":"record","trigger":{"pipeline":true},"start":"done","nodes":{"done":{"kind":"end"}}}`)
	done, err := r.Create(ctx, p, "TaskStage", records.Change{
		Values:      values{"name": "Done", "boardId": board.ID, "outcome": "completed", "position": 1},
		ColumnRules: &records.ColumnRules{EntryAutomations: json.RawMessage(`[{"key":"prepare","phase":"before"}]`), ExitAutomations: json.RawMessage(`[{"key":"notify","phase":"after"}]`)}})
	if err != nil {
		t.Fatal(err)
	}
	fCreate(t, r, p, "TaskStage", values{"name": "Paid", "boardId": board.ID, "outcome": "completed", "position": 2})
	start, err := r.Create(ctx, p, "TaskStage", records.Change{
		Values:      values{"name": "Queue", "boardId": board.ID},
		ColumnRules: &records.ColumnRules{DisabledTargets: json.RawMessage(`["` + done.ID + `"]`), ExitAutomations: json.RawMessage(`[{"key":"notify","phase":"after"}]`)}})
	if err != nil {
		t.Fatal(err)
	}
	card := fCreate(t, r, p, "Task", values{"name": "New", "boardId": board.ID, "stageId": start.ID})
	check := func(want int) {
		t.Helper()
		runs, err := r.WorkflowRuns(ctx, p, "notify", "", 10)
		if err != nil || len(runs.Items) != want {
			t.Fatal("unexpected starts", runs, err)
		}
	}
	complete := records.Change{Version: 1, Values: values{"status": "completed"}}
	if _, err := r.Update(ctx, p, "Task", card.ID, complete); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("disabled transition", err)
	}
	check(0)
	if _, err := r.Update(ctx, p, "TaskStage", start.ID, records.Change{Version: start.Version, Values: values{}, ColumnRules: &records.ColumnRules{DisabledTargets: json.RawMessage(`[]`)}}); err != nil {
		t.Fatal(err)
	}
	moved, err := r.Update(ctx, p, "Task", card.ID, complete)
	if err != nil || moved.Values["stageId"] != nil || moved.Values["name"] != "Prepared" {
		t.Fatal("implicit entry", moved, err)
	}
	check(1)
	reopened, err := r.Update(ctx, p, "Task", card.ID, records.Change{Version: 2, Values: values{"status": "open"}})
	if err != nil || reopened.Values["stageId"] != nil {
		t.Fatal("implicit exit", reopened, err)
	}
	check(2)
	f.drain()
}

func TestPipelineTransitionProcesses(t *testing.T) {
	ctx := t.Context()
	spec := strings.NewReplacer(
		`"kind":"normal"`, `"kind":"normal","exitAutomations":[{"key":"notify","phase":"after"}]`,
		`"kind":"failure"`, `"kind":"failure","entryAutomations":[{"key":"notify","phase":"after"}]`,
		`"from":"work","to":"lost"`, `"from":"work","to":"lost","conditions":[{"field":"amount","op":"eq","value":10}],"automations":[{"key":"prepare","phase":"before"},{"key":"notify","phase":"after"}]`,
		`"from":"new","to":"lost"`, `"from":"new","to":"lost","hooks":["legacy"]`,
	).Replace(pipelineDeal)
	f := columnWorkflowFixture(t, spec)
	prepare := f.publish("prepare", prepareDeal)
	if err := f.DeleteWorkflow(ctx, f.admin, "prepare", prepare.Revision, prepare.Published); !errors.Is(err, records.ErrInUse) {
		t.Fatal("removed process bound to a transition", err)
	}
	f.publish("notify", notifyDeal)
	f.publish("legacy", notifyDeal)
	check := func(want ...string) {
		t.Helper()
		runs, err := f.WorkflowRuns(ctx, f.admin, "", "", 10)
		if err != nil || len(runs.Items) != len(want) {
			t.Fatal(want, runs, err)
		}
		var got []string
		for _, run := range runs.Items {
			got = append(got, run.Process)
		}
		slices.Sort(got)
		if !slices.Equal(got, want) {
			t.Fatal(want, got)
		}
	}
	for i, policy := range []records.KanbanCapabilities{{}, {EntryAutomations: true, ExitAutomations: true}} {
		db := &Service{sessionPool: f.pool}
		db.ConfigureKanban(policy)
		r := db.Records(f.snapshot)
		row := fCreate(t, r, f.admin, "Deal", map[string]any{"name": "Order"})
		ref := records.Ref{Object: "Deal", ID: row.ID}
		cmd := pipelines.Command{Version: 1, ModelRevision: f.snapshot().Digest(), To: "work", Values: map[string]any{"amount": 1}}
		if _, err := r.Transition(ctx, f.admin, ref, cmd, false); err != nil {
			t.Fatal(err)
		}
		cmd.Version, cmd.To, cmd.Values = 2, "lost", map[string]any{"reason": "refused"}
		if preview, err := r.Transition(ctx, f.admin, ref, cmd, true); err != nil || preview.Values["amount"] != int64(10) {
			t.Fatal(preview, err)
		}
		if _, err := r.Update(ctx, f.admin, "Deal", row.ID, records.Change{Version: 2, Values: map[string]any{"amount": 2}}); err != nil {
			t.Fatal(err)
		}
		if _, err := r.Transition(ctx, f.admin, ref, cmd, false); !errors.Is(err, records.ErrVersionConflict) {
			t.Fatal("stale transition", err)
		}
		if i == 0 {
			check()
		} else {
			check("notify")
		}
		cmd.Version = 3
		if saved, err := r.Transition(ctx, f.admin, ref, cmd, false); err != nil || saved.Values["amount"] != int64(10) || saved.Version != 4 {
			t.Fatal(saved, err)
		}
	}
	check("notify", "notify")
	last := fCreate(t, f.RecordRepository, f.admin, "Deal", map[string]any{"name": "Direct"})
	cmd := pipelines.Command{Version: 1, ModelRevision: f.snapshot().Digest(), To: "lost"}
	if saved, err := f.Transition(ctx, f.admin, records.Ref{Object: "Deal", ID: last.ID}, cmd, false); err != nil || saved.Values["amount"] != nil || saved.Values["reason"] != "unqualified" {
		t.Fatal(saved, err)
	}
	check("legacy", "notify", "notify", "notify")
}
func TestKanbanPreparedProjection(t *testing.T) {
	ctx := t.Context()
	columns := strings.NewReplacer(
		`"fields":{`, `"fields":{"total":{"type":"integer","settings":{"formula":{"enabled":true,"expression":"{amount} * 2"}}},"note":{"type":"short_text","settings":{"rules":{"visible":[{"field":"amount","op":"gt","value":5}]}}},`,
		`"key":"waiting"`, `"key":"waiting","entryAutomations":[{"key":"prepare","phase":"before"}]`,
	).Replace(orderColumns)
	f := columnWorkflowFixture(t, columns)
	f.publish("prepare", prepareDeal)
	draft := records.Node{Object: "Deal", ID: records.NewID(), Values: map[string]any{"name": "Order", "status": "waiting", "amount": 5}}
	for _, selected := range []map[records.Ref]map[string]any{nil, {records.Ref{Object: "Deal", ID: draft.ID}: draft.Values}} {
		projection, err := f.ProjectDraft(ctx, f.admin, draft, nil, selected)
		if err != nil || len(projection.Preview) != 1 || projection.Preview[0].Values["total"] != int64(20) || draft.Values["amount"] != 5 {
			t.Fatal("prepared draft projection without replacing user inputs", projection, err)
		}
	}
	row := fCreate(t, f.RecordRepository, f.admin, "Deal", map[string]any{"name": "Order", "status": "new", "amount": 5})
	edit := records.Node{Object: "Deal", ID: row.ID, Version: 1, Values: map[string]any{"status": "waiting"}}
	for _, selected := range []map[records.Ref]map[string]any{nil, {records.Ref{Object: "Deal", ID: row.ID}: edit.Values}} {
		check, err := f.ValidateEdits(ctx, f.admin, edit, nil, selected)
		visible := check.RuleStates["note"].Visible
		if err != nil || len(check.Preview) != 1 || check.Preview[0].Values["total"] != int64(20) || visible == nil || *visible {
			t.Fatal("expected prepared amount in calculations and rules", check, err)
		}
	}
	if got, err := f.Update(ctx, f.admin, "Deal", row.ID, records.Change{Version: 1, Values: edit.Values}); err != nil || got.Values["total"] != int64(20) {
		t.Fatal("save", got, err)
	}
}
