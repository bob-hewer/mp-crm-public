package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/api/v1"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

const orderColumns = `{
  "fields":{
    "status":{"type":"enum","settings":{"options":["new","waiting","paid"]}},
    "balance":{"type":"integer"},
    "amount":{"type":"integer"}
  },
  "settings":{"kanbanColumns":[
    {"field":"status","key":"waiting","exit":[{"field":"balance","op":"lt","value":{"field":"amount"}}],"entry":[{"field":"amount","op":"gt","value":0}]}
  ]}
}`

func TestKanbanColumnEntry(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, pipelineFiles(orderColumns))
	create := records.Change{Values: map[string]any{"name": "Order", "status": "waiting", "amount": 0}}
	if _, err := r.Create(ctx, p, "Deal", create); len(records.ValidationIssues(err)) != 1 || records.ValidationIssues(err)[0].Code != "kanban_entry" {
		t.Fatal("create must enter the requested column", err)
	}
}

func TestKanbanReentry(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, pipelineFiles(orderColumns))
	order := fCreate(t, r, p, "Deal", map[string]any{"name": "Order", "status": "waiting", "amount": 100})
	update := func(values map[string]any) error {
		row, err := r.Update(ctx, p, "Deal", order.ID, records.Change{Version: order.Version, Values: values})
		if err == nil {
			order = row
		}
		return err
	}
	for _, values := range []map[string]any{{"amount": 0}, {"name": "Invoice", "status": "waiting"}, {"status": "new"}} {
		if err := update(values); err != nil {
			t.Fatal(values, err)
		}
	}
	if err := update(map[string]any{"status": "waiting"}); len(records.ValidationIssues(err)) != 1 {
		t.Fatal("accepted re-entry", err)
	}
	current, err := r.Get(ctx, p, "Deal", order.ID)
	if err != nil || current.Version != order.Version || current.Values["status"] != "new" {
		t.Fatal("moved on rejection", current, err)
	}
}

func TestKanbanSavedPipelineExit(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, pipelineFiles(pipelineDeal))
	order := fCreate(t, r, p, "Deal", map[string]any{"name": "Order"})
	ref := records.Ref{Object: "Deal", ID: order.ID}
	schema, err := r.RecordSchema(ctx, p, "Deal")
	if err != nil {
		t.Fatal(err)
	}
	for _, cmd := range []pipelines.Command{
		{ModelRevision: schema.Revision, Version: 1, To: "work", Values: map[string]any{"amount": 100}},
		{ModelRevision: schema.Revision, Version: 2, To: "lost", Values: map[string]any{"reason": "Cancelled"}},
	} {
		if _, err := r.Transition(ctx, p, ref, cmd, false); err != nil {
			t.Fatal("default policy must skip saved exits", err)
		}
	}
	if schema.Kanban == nil || !schema.Kanban.EntryConditions || schema.Kanban.ExitConditions || !schema.Kanban.Manage {
		t.Fatal("browser capabilities", schema.Kanban)
	}
}

func TestKanbanPrepaymentExit(t *testing.T) {
	ctx := t.Context()
	raw, pool, p := recordFixture(t, pipelineFiles(orderColumns))
	db := &Service{sessionPool: pool}
	db.ConfigureKanban(records.KanbanCapabilities{ExitConditions: true})
	r := db.Records(raw.snapshot)
	card := fCreate(t, r, p, "Deal", map[string]any{"name": "Order", "status": "waiting", "amount": 100, "balance": 100})
	anchor := fCreate(t, r, p, "Deal", map[string]any{"name": "Paid", "status": "paid"})
	move := presentation.BoardMove{Target: presentation.Target{Object: "Deal", ID: card.ID, Version: 1}, GroupBy: "status", Value: "paid", Position: &presentation.BoardPosition{Before: anchor.ID, BoardVersion: 1}}
	next := records.Node{Object: "Deal", ID: card.ID, Version: 1, Values: map[string]any{"status": "paid"}}
	reject := func(err error) {
		t.Helper()
		if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != "kanban_exit" {
			t.Fatal("unpaid order left the column", issues, err)
		}
	}
	_, err := r.ValidateEdits(ctx, p, next, nil, nil)
	reject(err)
	_, err = r.ValidateEdits(ctx, p, next, nil, map[records.Ref]map[string]any{{Object: "Deal", ID: card.ID}: next.Values})
	reject(err)
	_, err = r.MoveBoard(ctx, p, move)
	reject(err)
	_, err = r.ApplyBatch(ctx, p, "Deal", records.BatchCommand{Mode: "atomic", Action: "update", Items: []records.VersionedID{{ID: card.ID, Version: 1}}, Values: next.Values})
	reject(err)
	next.Values["balance"] = 50
	if _, err := r.ValidateEdits(ctx, p, next, nil, nil); err != nil {
		t.Fatal("partial payment", err)
	}
	if _, err := r.Update(ctx, p, "Deal", card.ID, records.Change{Version: 1, Values: map[string]any{"balance": 50}}); err != nil {
		t.Fatal(err)
	}
	move.Version = 2
	if _, err := r.MoveBoard(ctx, p, move); err != nil {
		t.Fatal("failed move changed position or version", err)
	}
}

func TestKanbanTaskColumnRulesUpgrade(t *testing.T) {
	ctx := t.Context()
	r, pool, actor := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	board := fCreate(t, r, actor, "TaskBoard", map[string]any{"name": "Existing board"})
	stage := fCreate(t, r, actor, "TaskStage", map[string]any{"name": "Review", "boardId": board.ID})
	// Simulate an accepted catalog from before named columns had a rule store.
	if _, err := pool.Exec(ctx, "ALTER TABLE "+accountRegistration+" DROP COLUMN task_column_rules_store; DROP TABLE "+taskColumnRules); err != nil {
		t.Fatal(err)
	}
	if err := db.VerifyCatalog(ctx, r.snapshot()); !errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("expected a pending upgrade for the existing catalog", err)
	}
	if err := db.PublishCatalog(ctx, r.snapshot(), false); err != nil {
		t.Fatal(err)
	}
	if err := db.VerifyCatalog(ctx, r.snapshot()); err != nil {
		t.Fatal(err)
	}
	row, err := r.Get(ctx, actor, "TaskStage", stage.ID)
	if err != nil || row.Version != stage.Version || row.Values["name"] != "Review" || row.ColumnRules == nil || row.ColumnRules.Entry != nil {
		t.Fatal("upgrade changed the existing column", row, err)
	}
	// Losing an already registered store requires recovery, not an upgrade.
	if _, err := pool.Exec(ctx, "DROP TABLE "+taskColumnRules); err != nil {
		t.Fatal(err)
	}
	if err := db.VerifyCatalog(ctx, r.snapshot()); err == nil || errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("misclassified a lost rule store", err)
	}
}

func TestKanbanTaskStageRules(t *testing.T) {
	ctx := t.Context()
	base, pool, p := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	db.ConfigureKanban(records.KanbanCapabilities{EntryConditions: true, ExitConditions: true})
	r := db.Records(base.snapshot)
	type values = map[string]any
	board := fCreate(t, r, p, "TaskBoard", values{"name": "Board"})
	src := fCreate(t, r, p, "TaskStage", values{"name": "Draft", "boardId": board.ID})
	conditions := records.ColumnRules{Entry: json.RawMessage(`[{"field":"name","op":"eq","value":"Ready"}]`), Exit: json.RawMessage(`[{"field":"name","op":"eq","value":"Checked"}]`)}
	stage, err := r.Create(ctx, p, "TaskStage", records.Change{Values: values{"name": "Review", "boardId": board.ID}, ColumnRules: &conditions})
	if err != nil {
		t.Fatal(err)
	}
	hidden, err := base.Get(ctx, p, "TaskStage", stage.ID)
	if err != nil || hidden.ColumnRules == nil || hidden.ColumnRules.Exit != nil || hidden.ColumnRules.Entry == nil {
		t.Fatal("disabled exit was read or entry lost", hidden, err)
	}
	if _, err := base.Update(ctx, p, "TaskStage", stage.ID, records.Change{Version: 1, Values: values{"name": "Verify"}}); err != nil {
		t.Fatal(err)
	}
	visible, err := r.Get(ctx, p, "TaskStage", stage.ID)
	if err != nil || visible.ColumnRules == nil || visible.ColumnRules.Exit == nil {
		t.Fatal("exit lost on edit", visible, err)
	}
	task := values{"name": "Draft", "boardId": board.ID, "stageId": stage.ID}
	if _, err := r.Create(ctx, p, "Task", records.Change{Values: task}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("created without meeting entry conditions", err)
	}
	task["stageId"] = src.ID
	current := fCreate(t, r, p, "Task", task)
	edit := tasks.Edit{ID: current.ID, Version: 1, Values: values{"stageId": stage.ID}}
	for _, preview := range []bool{true, false} {
		if _, err := r.TaskPlan(ctx, p, []tasks.Edit{edit}, preview); !errors.Is(err, records.ErrInvalid) {
			t.Fatal(preview, err)
		}
	}
	edit.Values["name"] = "Ready"
	if _, err := r.TaskPlan(ctx, p, []tasks.Edit{edit}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Update(ctx, p, "TaskStage", stage.ID, records.Change{Version: 2, Values: values{"name": "Verify"}, ColumnRules: &records.ColumnRules{Entry: conditions.Exit}}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.TaskPlan(ctx, p, []tasks.Edit{edit}, false); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("stale preview authorized commit", err)
	}
	edit.Values["name"] = "Checked"
	if _, err := r.TaskPlan(ctx, p, []tasks.Edit{edit}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Update(ctx, p, "Task", current.ID, records.Change{Version: 2, Values: values{"name": "Draft", "stageId": src.ID}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("ignored exit", err)
	}
	if _, err := base.Update(ctx, p, "Task", current.ID, records.Change{Version: 2, Values: values{"name": "Draft", "stageId": src.ID}}); err != nil {
		t.Fatal("disabled exit evaluated", err)
	}
}

func TestKanbanTaskStatusConditions(t *testing.T) {
	ctx := t.Context()
	base, pool, actor := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	db.ConfigureKanban(records.KanbanCapabilities{EntryConditions: true, ExitConditions: true})
	r := db.Records(base.snapshot)
	type values = map[string]any
	board := fCreate(t, r, actor, "TaskBoard", values{"name": "Delivery"})
	start := fCreate(t, r, actor, "TaskStage", values{"name": "Queue", "boardId": board.ID})
	rules := records.ColumnRules{
		Entry: json.RawMessage(`[{"field":"name","op":"eq","value":"Ready"}]`),
		Exit:  json.RawMessage(`[{"field":"name","op":"eq","value":"Revised"}]`),
	}
	if _, err := r.Create(ctx, actor, "TaskStage", records.Change{Values: values{"name": "Done", "boardId": board.ID, "outcome": "completed"}, ColumnRules: &rules}); err != nil {
		t.Fatal(err)
	}
	card := fCreate(t, r, actor, "Task", values{"name": "Draft", "boardId": board.ID, "stageId": start.ID})
	ref := records.Ref{Object: "Task", ID: card.ID}
	reject := func(status, code string) {
		t.Helper()
		edit := records.Node{Object: "Task", ID: card.ID, Version: card.Version, Values: values{"status": status}}
		assertPreviewAndSaveIssue(t, r, actor, edit, nil, map[records.Ref]values{ref: edit.Values},
			records.FieldError{Object: "Task", ID: card.ID, Field: "stage", Code: code})
	}
	reject("completed", "kanban_entry")
	card, err := r.Update(ctx, actor, "Task", card.ID, records.Change{Version: card.Version, Values: values{"name": "Ready", "status": "completed"}})
	if err != nil || card.Values["stageId"] != nil {
		t.Fatal("status change must preserve an implicit column", card, err)
	}
	reject("open", "kanban_exit")
}

func TestKanbanBrowserAndIntegration(t *testing.T) {
	ctx := t.Context()
	columns := strings.Replace(orderColumns, `"kanbanColumns":[`, `"kanbanColumns":[{"field":"status","key":"paid","entryAutomations":[{"key":"prepare","phase":"before"}]},`, 1)
	spec := strings.Replace(columns, `"key":"waiting"`, `"key":"waiting","disabledTargets":["paid"],"required":["balance"]`, 1)
	repo, pool, p := aclRecordFixture(t, pipelineFiles(spec))
	ordinary := discussionMember(t, repo, p, "kanban-member@example.org")
	r := repo.RecordRepository
	type values = map[string]any
	role := fCreate(t, repo, p, "Role", values{"name": "Manager", "key": "manager", "users": []any{values{"id": ordinary.SubjectID}}})
	grant := relationGrants(t, repo, p, role.ID)
	grant("TaskBoard", "read")
	grant("TaskStage", "read", "update")
	grant("Deal", "read", "create", "update")
	board := fCreate(t, r, p, "TaskBoard", map[string]any{"name": "Studio"})
	stage := fCreate(t, r, p, "TaskStage", map[string]any{"name": "Review", "boardId": board.ID})
	f := workflowFixture{T: t, RecordRepository: r, pool: pool, admin: p}
	f.publish("prepare", prepareDeal)
	f.publish("onTask", `{"label":"Notify","object":"Task","scope":"record","trigger":{"pipeline":true},"start":"done","nodes":{"done":{"kind":"end"}}}`)
	db := &Service{sessionPool: pool}
	db.ConfigureKanban(records.KanbanCapabilities{EntryConditions: true, EntryAutomations: true, EntryRequired: true, Transitions: true})
	writer := db.Records(r.snapshot)
	h := &recordhttp.Handler{Repository: writer, Snapshot: r.snapshot}
	path := "/records/TaskStage/" + stage.ID
	route, _ := recordhttp.Match(path)
	rules := `{"version":1,"values":{"name":"Review"},"columnRules":{"required":["deadline"],"entryAutomations":[{"key":"onTask","phase":"after"}],"entry":[{"field":"name","op":"eq","value":"Reviewed"}]}}`
	save := func(actor iam.Principal, body string) error {
		req := httptest.NewRequestWithContext(ctx, "PATCH", path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		_, err := h.Execute(httptest.NewRecorder(), req, actor, route)
		return err
	}
	if err := save(p, rules); err != nil {
		t.Fatal("browser change", err)
	}
	if err := save(p, rules); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("accepted stale version", err)
	}
	if err := save(ordinary, strings.Replace(rules, "1", "2", 1)); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("ordinary editor changed private settings", err)
	}
	next := fCreate(t, r, p, "TaskStage", values{"name": "Print", "boardId": board.ID})
	direction := `{"version":2,"values":{},"columnRules":{"disabledTargets":["` + next.ID + `"]}}`
	if err := save(ordinary, direction); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("ordinary editor changed a direction", err)
	}
	if err := save(p, direction); err != nil {
		t.Fatal("browser change", err)
	}
	if row, err := writer.Get(ctx, p, "TaskStage", stage.ID); err != nil || row.ColumnRules == nil || row.ColumnRules.Required == nil || row.ColumnRules.Entry == nil || row.ColumnRules.EntryAutomations == nil || row.ColumnRules.DisabledTargets == nil {
		t.Fatal("saving the route must preserve conditions", row, err)
	}
	if row, err := writer.Get(ctx, ordinary, "TaskStage", stage.ID); err != nil || row.ColumnRules != nil {
		t.Fatal("leaked rules", row, err)
	}
	accounts := repo.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, p, "writer", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	role, err = r.Get(ctx, p, "Role", role.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.ChangeLink(ctx, p, "Role", role.ID, "users", records.Ref{Object: "User", ID: key.UserID}, true, role.Version); err != nil {
		t.Fatal(err)
	}
	router := v1.NewRecordRouter(accounts, h)
	call := func(method, path, body string, want int) string {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, method, path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+key.Token)
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		reply := httptest.NewRecorder()
		router.ServeHTTP(reply, req)
		if reply.Code != want {
			t.Fatal(path, reply.Code, reply.Body)
		}
		return reply.Body.String()
	}
	if strings.Contains(call("GET", "/records/Deal/schema", "", 200), "\"kanban\"") {
		t.Fatal("exposed editor capabilities via v1")
	}
	call("PATCH", path, rules, 400)
	if strings.Contains(call("GET", path, "", 200), "onTask") {
		t.Fatal("exposed task automation via v1")
	}
	paid := call("POST", "/records/Deal", `{"values":{"name":"Paid","status":"paid"}}`, 201)
	if !strings.Contains(paid, `"amount":10`) {
		t.Fatal("v1 skipped entry preparation", paid)
	}
	call("PATCH", path, direction, 400)
	row := fCreate(t, r, p, "Deal", values{"name": "Sale", "status": "waiting", "amount": 10, "balance": 0})
	reply := call("PATCH", "/records/Deal/"+row.ID, `{"version":1,"values":{"status":"paid"}}`, 400)
	if !strings.Contains(reply, "kanban_transition") {
		t.Fatal("unexpected reason for rejection", reply)
	}
	if current, err := r.Get(ctx, p, "Deal", row.ID); err != nil || current.Version != 1 || current.Values["status"] != "waiting" {
		t.Fatal("a rejected API change must leave the row untouched", current, err)
	}
	call("POST", "/records/Deal", `{"values":{"name":"Pending","status":"waiting","amount":0}}`, 400)
	call("POST", "/records/Deal", `{"values":{"name":"Pending","status":"waiting","amount":10}}`, 400)
	call("POST", "/records/Deal", `{"values":{"name":"Pending","status":"waiting","amount":10,"balance":0}}`, 201)
}

func TestKanbanWorkflow(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, pipelineFiles(orderColumns))
	q, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r, pool, p, q}
	f.publish("hold", `{"label":"Wait for payment","object":"Deal","scope":"record","placements":["button"],"start":"move","nodes":{
 "move":{"kind":"command","commands":[{"op":"update","object":"Deal","id":{"ref":"context.id"},"version":{"ref":"context.version"},"values":{"status":{"literal":"waiting"}}}]}}}`)
	order := fCreate(t, r, p, "Deal", map[string]any{"name": "Order", "status": "new", "amount": 0})
	run, err := r.StartWorkflow(ctx, p, "hold", "run", workflows.Input{ID: order.ID}, "hold")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	current, err := r.Get(ctx, p, "Deal", order.ID)
	if err != nil || f.run(run.ID).Status != "failed" || current.Version != order.Version || current.Values["status"] != "new" {
		t.Fatal(current, err)
	}
}

func TestKanbanImportPreview(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, pipelineFiles(orderColumns))
	cat := r.snapshot()
	_, preview, err := r.PrepareSheetImport(ctx, p, "Deal", cat.Digest(), cat, false)
	if err != nil {
		t.Fatal(err)
	}
	rows := []map[string]any{
		{"name": "Rejected", "status": "waiting", "amount": 0},
		{"name": "Allowed", "status": "waiting", "amount": 100},
	}
	issues, err := preview(ctx, rows)
	if err != nil || len(issues) != 2 || !errors.Is(issues[0], records.ErrInvalid) || issues[1] != nil {
		t.Fatal(issues, err)
	}
	page := [][]records.Node{{{Object: "Deal", ID: records.NewID(), Values: rows[0]}}}
	if err := r.InspectImport(ctx, p, cat.Digest(), cat, page, nil); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("configuration preview", err)
	}
}

func TestKanbanConditionVisibility(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, pipelineFiles(orderColumns))
	type values = map[string]any
	actor := discussionMember(t, r, admin, "columns@example.org")
	role := fCreate(t, r, admin, "Role", values{"name": "Column editor", "key": "column_editor", "users": []any{values{"id": actor.SubjectID}}})
	if err := r.publishACL(ctx, admin, "Deal", records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all", Fields: []string{"name", "status"}},
		{RoleID: role.ID, Action: "update", Scope: "all", Fields: []string{"status"}},
	}}); err != nil {
		t.Fatal(err)
	}
	for _, amount := range []int{0, 100} {
		order := fCreate(t, r, admin, "Deal", values{"name": "Order", "status": "new", "amount": amount})
		move := records.Change{Version: order.Version, Values: values{"status": "waiting"}}
		_, err := r.ValidateEdits(ctx, actor, records.Node{Object: "Deal", ID: order.ID, Version: order.Version, Values: move.Values}, nil, nil)
		if !errors.Is(err, records.ErrForbidden) || len(records.ValidationIssues(err)) > 0 {
			t.Fatal("preview disclosed hidden amount", err)
		}
		if _, err := r.Update(ctx, actor, "Deal", order.ID, move); !errors.Is(err, records.ErrForbidden) || len(records.ValidationIssues(err)) > 0 {
			t.Fatal("write disclosed hidden amount", err)
		}
		move.Values["status"] = "paid"
		if _, err := r.Update(ctx, actor, "Deal", order.ID, move); err != nil {
			t.Fatal("unrelated column", err)
		}
	}
}

type countTaskColumnReads struct{ countRecordQueries }

func (c *countTaskColumnReads) TraceQueryStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	if strings.HasPrefix(d.SQL, "SELECT") && strings.Contains(d.SQL, taskColumnRules) {
		c.n.Add(1)
	}
	return ctx
}

func TestKanbanDisabledQueries(t *testing.T) {
	ctx := t.Context()
	base, pool, actor := recordFixture(t, nil)
	type values = map[string]any
	board := fCreate(t, base, actor, "TaskBoard", values{"name": "Board"})
	src := fCreate(t, base, actor, "TaskStage", values{"name": "Queue", "boardId": board.ID})
	dst := fCreate(t, base, actor, "TaskStage", values{"name": "Review", "boardId": board.ID})
	row := fCreate(t, base, actor, "Task", values{"name": "Order", "boardId": board.ID, "stageId": src.ID})
	cfg := pool.Config()
	counter := new(countTaskColumnReads)
	cfg.ConnConfig.Tracer = counter
	traced, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer traced.Close()
	for _, step := range []struct {
		entry, exit, routes, required, requiredExit bool
		stage                                       string
		reads                                       int64
	}{
		{true, true, true, true, true, src.ID, 0}, {false, false, false, false, false, dst.ID, 0}, {true, false, false, false, false, src.ID, 1},
		{false, true, false, false, false, dst.ID, 1}, {true, true, false, false, false, src.ID, 2}, {false, false, true, false, false, dst.ID, 1},
		{true, true, true, false, false, src.ID, 3}, {false, false, false, true, false, dst.ID, 1}, {false, false, false, false, true, src.ID, 1},
		{true, true, true, true, true, dst.ID, 5},
	} {
		db := &Service{sessionPool: traced}
		db.ConfigureKanban(records.KanbanCapabilities{EntryConditions: step.entry, ExitConditions: step.exit, Transitions: step.routes, EntryRequired: step.required, ExitRequired: step.requiredExit})
		r := db.Records(base.snapshot)
		counter.n.Store(0)
		row, err = r.Update(ctx, actor, "Task", row.ID, records.Change{Version: row.Version, Values: values{"stageId": step.stage}})
		if err != nil || counter.n.Load() != step.reads {
			t.Fatal("queried disabled or unchanged rules", step, counter.n.Load(), err)
		}
	}
}

func TestKanbanTaskUnlink(t *testing.T) {
	ctx := t.Context()
	base, pool, p := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	db.ConfigureKanban(records.KanbanCapabilities{EntryConditions: true, ExitConditions: true})
	r := db.Records(base.snapshot)
	type values = map[string]any
	board := fCreate(t, r, p, "TaskBoard", values{"name": "Board"})
	first := fCreate(t, r, p, "TaskStage", values{"name": "First", "boardId": board.ID, "position": 10})
	second := fCreate(t, r, p, "TaskStage", values{"name": "Second", "boardId": board.ID, "position": 20})
	card := fCreate(t, r, p, "Task", values{"name": "Blocked", "boardId": board.ID, "stageId": second.ID})
	condition := json.RawMessage(`[{"field":"name","op":"eq","value":"Ready"}]`)
	setRules := func(stage records.Row, rules records.ColumnRules) {
		t.Helper()
		if _, err := r.Update(ctx, p, "TaskStage", stage.ID, records.Change{Version: stage.Version, Values: values{}, ColumnRules: &rules}); err != nil {
			t.Fatal(err)
		}
	}
	setRules(first, records.ColumnRules{Entry: condition})
	unlink := func(field, object, id string, version int64) (records.Row, error) {
		return r.ChangeLink(ctx, p, "Task", card.ID, field, records.Ref{Object: object, ID: id}, false, version)
	}
	reject := func(field, object, id, code string) {
		t.Helper()
		_, err := unlink(field, object, id, card.Version)
		if issues := records.ValidationIssues(err); len(issues) == 0 || issues[0].Code != code {
			t.Fatalf("unlink %s should enforce %s, got %v %v", field, code, issues, err)
		}
	}
	reject("stage", "TaskStage", second.ID, "kanban_entry")
	setRules(second, records.ColumnRules{Exit: condition})
	reject("stage", "TaskStage", second.ID, "kanban_exit")
	reject("board", "TaskBoard", board.ID, "kanban_exit")
	if got, err := unlink("stage", "TaskStage", first.ID, card.Version); err != nil || got.Version != card.Version || got.Values["stageId"] != second.ID {
		t.Fatal("different target must not move the task", got, err)
	}
	if _, err := r.Update(ctx, p, "Task", card.ID, records.Change{Version: card.Version, Values: values{"name": "Ready"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := unlink("stage", "TaskStage", second.ID, card.Version); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("stale version", err)
	}
	if got, err := unlink("board", "TaskBoard", board.ID, card.Version+1); err != nil || got.Values["boardId"] != nil || got.Values["stageId"] != nil {
		t.Fatal("leaving the board must clear its explicit stage", got, err)
	}
}

func TestKanbanImportPreviewSkipsPreparation(t *testing.T) {
	ctx := t.Context()
	f := columnWorkflowFixture(t, strings.Replace(orderColumns, `"key":"waiting"`, `"key":"waiting","entryAutomations":[{"key":"prepare","phase":"before"}]`, 1))
	f.publish("prepare", prepareDeal)
	cat := f.snapshot()
	rows := []map[string]any{{"name": "Unpaid", "status": "waiting", "amount": 0}}
	for _, skip := range []bool{false, true} {
		_, preview, err := f.PrepareSheetImport(ctx, f.admin, "Deal", cat.Digest(), cat, skip)
		if err != nil {
			t.Fatal(err)
		}
		issues, err := preview(ctx, rows)
		if err != nil || len(issues) != 1 || errors.Is(issues[0], records.ErrInvalid) != skip {
			t.Error("sheet preview", skip, issues, err)
		}
	}
	page := [][]records.Node{{{Object: "Deal", ID: records.NewID(), Values: rows[0]}}}
	if err := f.InspectImport(ctx, f.admin, cat.Digest(), cat, page, nil); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("configuration preview must skip preparation", err)
	}
}
