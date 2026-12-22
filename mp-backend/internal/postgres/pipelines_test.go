package postgres

import (
	"encoding/json"
	"errors"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/api/v1"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
	"mpcrm/resources"
)

const pipelineDeal = `{
    "fields":{
        "stage":{"type":"enum","settings":{"options":["new","work","won","lost"]}},
        "owner":{"type":"relation"},
        "approved":{"type":"boolean"},
        "done":{"type":"datetime"},
        "amount":{"type":"integer"},
        "reason":{"type":"short_text"},
        "note":{"type":"short_text","settings":{"rules":{"required":[{"field":"stage","op":"eq","value":"won"}]}}}
    },
    "relations":{"owner":{"targets":["User"]}},
    "settings":{"pipeline":{"field":"stage","assignee":"owner","wip":10,"perAssignee":2,
        "stages":[
            {"key":"new","kind":"start"},
            {"key":"work","kind":"normal","wip":1,"perAssignee":1,"entry":[{"field":"amount","op":"gt","value":0}],"exit":[{"field":"approved","op":"eq","value":true}]},
            {"key":"won","kind":"success"},
            {"key":"lost","kind":"failure","required":["reason"]}
        ],
        "transitions":[
            {"from":"new","to":"work","required":["amount"],"effects":[{"field":"owner","kind":"actor"}]},
            {"from":"work","to":"won","effects":[{"field":"done","kind":"now"},{"field":"reason","kind":"clear"}]},
            {"from":"new","to":"lost","effects":[{"field":"reason","kind":"set","value":"unqualified"}]},
            {"from":"work","to":"lost"},
            {"from":"lost","to":"new"},
            {"from":"won","to":"new","effects":[{"field":"done","kind":"clear"},{"field":"approved","kind":"clear"}]}
        ]
    }}
}`

func pipelineFiles(spec string) fstest.MapFS {
	return fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(spec)}}
}

func TestPipelineActivationChecksExistingCards(t *testing.T) {
	ctx := t.Context()
	var definition map[string]json.RawMessage
	if err := json.Unmarshal([]byte(pipelineDeal), &definition); err != nil {
		t.Fatal(err)
	}
	delete(definition, "settings")
	raw, err := json.Marshal(definition)
	if err != nil {
		t.Fatal(err)
	}
	r, pool, p := recordFixture(t, pipelineFiles(string(raw)))
	plain := r.snapshot()
	active, err := metadata.Load(resources.Factory(), pipelineFiles(pipelineDeal))
	if err != nil {
		t.Fatal(err)
	}
	db := &Service{sessionPool: pool}
	row := fCreate(t, r, p, "Deal", map[string]any{"name": "old"})
	if err := r.Delete(ctx, p, "Deal", row.ID, 1); err != nil {
		t.Fatal(err)
	}
	if err := db.PublishCatalog(ctx, active, false); !errors.Is(err, metadata.ErrInvalidChange) || !strings.Contains(err.Error(), "outside the stage graph") {
		t.Fatal("archived card without a stage", err)
	}
	restored, err := r.Restore(ctx, p, "Deal", row.ID, 2)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = r.Update(ctx, p, "Deal", row.ID, records.Change{Version: restored.Version, Values: map[string]any{"stage": "work"}}); err != nil {
		t.Fatal(err)
	}
	second := fCreate(t, r, p, "Deal", map[string]any{"name": "other", "stage": "work"})
	if err := db.PublishCatalog(ctx, active, false); !errors.Is(err, metadata.ErrInvalidChange) || !strings.Contains(err.Error(), "exceeds pipeline capacity") {
		t.Fatal("capacity already exceeded", err)
	}
	if err := r.Delete(ctx, p, "Deal", second.ID, 1); err != nil {
		t.Fatal(err)
	}
	scoped := db.Records(func() *metadata.Catalog { return active })
	ref := records.Ref{Object: "Deal", ID: row.ID}
	for i := 1; i <= 2; i++ {
		if err := db.PublishCatalog(ctx, active, false); err != nil {
			t.Fatal(err)
		}
		state, err := scoped.Pipeline(ctx, p, ref, 0)
		if err != nil || state.Stage != "work" || len(state.History) != i || state.History[0].ExitedAt != nil {
			t.Fatal(state, err)
		}
		if i == 2 && state.History[1].ExitedAt == nil {
			t.Fatal("previous visit was not closed", state)
		}
		if err := db.PublishCatalog(ctx, plain, false); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPipelineTransitionCandidateAndAtomicGuards(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, pipelineFiles(pipelineDeal))
	db := &Service{sessionPool: pool}
	db.ConfigureKanban(records.KanbanCapabilities{EntryConditions: true, ExitConditions: true, EntryRequired: true})
	r = db.Records(r.snapshot)
	row := fCreate(t, r, p, "Deal", map[string]any{"name": "visible", "reason": "old"})
	ref := records.Ref{Object: "Deal", ID: row.ID}
	state := func(want string, version int64) pipelines.State {
		t.Helper()
		view, err := r.Pipeline(ctx, p, ref, 0)
		if err != nil || view.Field != "stage" || view.Stage != want || view.Version != version || len(view.History) != int(version) || view.History[0].Stage != want || view.History[0].ExitedAt != nil {
			t.Fatal(view, err)
		}
		for _, v := range view.History[1:] {
			if v.ExitedAt == nil || v.EnteredAt.After(*v.ExitedAt) {
				t.Fatal(v)
			}
		}
		return view
	}
	initial := state("new", 1)
	if len(initial.Transitions) != 2 || initial.Transitions[0].Kind != "move" {
		t.Fatal(initial)
	}
	schema, err := r.RecordSchema(ctx, p, "Deal")
	if err != nil || schema.Fields["stage"].Update {
		t.Fatal(schema, err)
	}
	if _, err := r.Create(ctx, p, "Deal", records.Change{Values: map[string]any{"name": "bypass", "stage": "won"}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
	bypass := map[string]any{"stage": "lost", "reason": "bypass"}
	if _, err := r.Update(ctx, p, "Deal", row.ID, records.Change{Version: 1, Values: bypass}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := r.ApplyBatch(ctx, p, "Deal", records.BatchCommand{Mode: "atomic", Action: "update", Items: []records.VersionedID{{ID: row.ID, Version: 1}}, Values: bypass}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	move := pipelines.Command{Version: 1, ModelRevision: initial.ModelRevision, To: "work"}
	for _, tc := range []struct {
		version      int64
		revision, to string
		values       map[string]any
		want         error
	}{
		{1, "stale", "work", nil, pipelines.ErrModelRevision},
		{2, move.ModelRevision, "work", nil, records.ErrVersionConflict},
		{1, move.ModelRevision, "won", nil, records.ErrForbidden},
		{1, move.ModelRevision, "work", map[string]any{"stage": "work"}, records.ErrInvalid},
		{1, move.ModelRevision, "work", map[string]any{"ownerId": p.SubjectID}, records.ErrInvalid},
		{1, move.ModelRevision, "work", map[string]any{"amount": -1}, records.ErrInvalid},
	} {
		_, err := r.Transition(ctx, p, ref, pipelines.Command{Version: tc.version, ModelRevision: tc.revision, To: tc.to, Values: tc.values}, false)
		if !errors.Is(err, tc.want) {
			t.Fatalf("got %v for %+v", err, tc)
		}
	}
	if _, err := r.Transition(ctx, p, ref, move, true); len(records.ValidationIssues(err)) != 2 {
		t.Fatal(records.ValidationIssues(err), err)
	}
	move.Values = map[string]any{"amount": 10}
	for _, preview := range []bool{true, false} {
		got, err := r.Transition(ctx, p, ref, move, preview)
		if err != nil || got.Version != 2 || got.Values["stage"] != "work" || got.Values["ownerId"] != p.SubjectID {
			t.Fatal(got, err)
		}
		if preview {
			state("new", 1)
		}
	}
	work := state("work", 2)
	if work.History[0].EnteredAt != *work.History[1].ExitedAt {
		t.Fatal(work)
	}
	move.Version, move.To, move.Values = 2, "won", map[string]any{"approved": true}
	if _, err := r.Transition(ctx, p, ref, move, false); len(records.ValidationIssues(err)) != 1 || records.ValidationIssues(err)[0].Field != "note" {
		t.Fatal(err)
	}
	move.Values = map[string]any{"note": "ok"}
	if _, err := r.Transition(ctx, p, ref, move, false); len(records.ValidationIssues(err)) != 1 || records.ValidationIssues(err)[0].Code != "pipeline_exit" {
		t.Fatal(err)
	}
	state("work", 2)
	move.Values["approved"] = true
	won, err := r.Transition(ctx, p, ref, move, false)
	if err != nil || won.Values["reason"] != nil || won.Values["done"] == nil {
		t.Fatal(won, err)
	}
	when, err := time.Parse(time.RFC3339Nano, won.Values["done"].(string))
	if err != nil || !when.Equal(state("won", 3).History[0].EnteredAt) {
		t.Fatal(when, err)
	}
	move.Version, move.To, move.Values = 3, "new", nil
	reopened, err := r.Transition(ctx, p, ref, move, false)
	if err != nil || reopened.Values["done"] != nil || reopened.Values["approved"] != nil {
		t.Fatal(reopened, err)
	}
	state("new", 4)
	move.Version, move.To = 4, "lost"
	lost, err := r.Transition(ctx, p, ref, move, false)
	if err != nil || lost.Values["reason"] != "unqualified" {
		t.Fatal(lost, err)
	}
	state("lost", 5)
	if err := (&Service{sessionPool: pool}).PublishCatalog(ctx, r.snapshot(), false); err != nil {
		t.Fatal(err)
	}
	state("lost", 5)
}

func TestPipelineCapacityConcurrentAndRestore(t *testing.T) {
	ctx := t.Context()
	r, _, admin := recordFixture(t, pipelineFiles(pipelineDeal))
	type result struct {
		row records.Row
		err error
	}
	start := make(chan struct{})
	results := make(chan result, 2)
	for _, name := range []string{"a", "b"} {
		row := fCreate(t, r, admin, "Deal", map[string]any{"name": name})
		go func() {
			<-start
			ref := records.Ref{Object: "Deal", ID: row.ID}
			_, err := r.Transition(ctx, admin, ref, pipelines.Command{Version: 1, ModelRevision: r.snapshot().Digest(), To: "work", Values: map[string]any{"amount": 5}}, false)
			results <- result{row, err}
		}()
	}
	close(start)
	a, b := <-results, <-results
	if b.err == nil {
		a, b = b, a
	}
	if a.err != nil || !errors.Is(b.err, pipelines.ErrWIP) {
		t.Fatal(a.err, b.err)
	}
	if err := r.Delete(ctx, admin, "Deal", a.row.ID, 2); err != nil {
		t.Fatal(err)
	}
	cmd := pipelines.Command{Version: 1, ModelRevision: r.snapshot().Digest(), To: "work", Values: map[string]any{"amount": 11}}
	if _, err := r.Transition(ctx, admin, records.Ref{Object: "Deal", ID: b.row.ID}, cmd, false); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Restore(ctx, admin, "Deal", a.row.ID, 3); !errors.Is(err, pipelines.ErrWIP) {
		t.Fatal(err)
	}
	if err := r.Delete(ctx, admin, "Deal", b.row.ID, 2); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Restore(ctx, admin, "Deal", a.row.ID, 3); err != nil {
		t.Fatal(err)
	}
	view, err := r.Pipeline(ctx, admin, records.Ref{Object: "Deal", ID: a.row.ID}, 0)
	if err != nil || view.Stage != "work" || len(view.History) != 3 {
		t.Fatal(view, err)
	}
}

func TestPipelineAssigneeAndModelLimits(t *testing.T) {
	ctx := t.Context()
	spec := strings.Replace(pipelineDeal, `"wip":10,"perAssignee":2`, `"wip":2,"perAssignee":1`, 1)
	r, _, admin := recordFixture(t, pipelineFiles(spec))
	first := fCreate(t, r, admin, "Deal", map[string]any{"name": "a", "ownerId": admin.SubjectID})
	second := fCreate(t, r, admin, "Deal", map[string]any{"name": "b"})
	if _, err := r.Update(ctx, admin, "Deal", second.ID, records.Change{Version: 1, Values: map[string]any{"ownerId": admin.SubjectID}}); !errors.Is(err, pipelines.ErrWIP) {
		t.Fatal(err)
	}
	if _, err := r.Create(ctx, admin, "Deal", records.Change{Values: map[string]any{"name": "c"}}); !errors.Is(err, pipelines.ErrWIP) {
		t.Fatal(err)
	}
	if _, err := r.Transition(ctx, admin, records.Ref{Object: "Deal", ID: first.ID}, pipelines.Command{Version: 1, ModelRevision: r.snapshot().Digest(), To: "lost"}, false); err != nil {
		t.Fatal(err)
	}
	fCreate(t, r, admin, "Deal", map[string]any{"name": "c", "ownerId": admin.SubjectID})
	if _, err := r.Transition(ctx, admin, records.Ref{Object: "Deal", ID: first.ID}, pipelines.Command{Version: 2, ModelRevision: r.snapshot().Digest(), To: "new"}, false); !errors.Is(err, pipelines.ErrWIP) {
		t.Fatal(err)
	}
}

func TestPipelineVisibilityAndRoleFence(t *testing.T) {
	ctx := t.Context()
	const rule = `"from":"new","to":"lost","roles":["` + metadata.GeneralRoleID + `"],"conditions":[{"field":"approved","op":"eq","value":true}]`
	spec := strings.Replace(pipelineDeal, `"from":"new","to":"lost"`, rule, 1)
	r, _, admin := aclRecordFixture(t, pipelineFiles(spec))
	row := fCreate(t, r, admin, "Deal", map[string]any{"name": "a", "approved": true})
	ref := records.Ref{Object: "Deal", ID: row.ID}
	key, err := r.service.Accounts().IssueRecordKey(ctx, admin, "Pipeline API", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	p, err := r.service.Accounts().AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	ids := func(id string) []any { return []any{map[string]any{"id": id}} }
	role := fCreate(t, r, admin, "Role", map[string]any{"key": "seller", "name": "Seller", "users": ids(p.SubjectID)})
	policy := metadata.ObjectACL{Grants: []metadata.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "all"}}}
	if err := r.publishACL(ctx, admin, "Deal", policy); err != nil {
		t.Fatal(err)
	}
	view, err := r.Pipeline(ctx, p, ref, 0)
	if err != nil || len(view.History) != 0 || len(view.Transitions) != 0 {
		t.Fatal(view, err)
	}
	schema, err := r.RecordSchema(ctx, p, "Deal")
	if err != nil || len(schema.Pipelines) != 1 || len(schema.Pipelines[0].StartActions) != 0 {
		t.Fatal(schema.Pipelines, err)
	}
	if _, err := r.Analytics(ctx, p, presentation.Dataset{Object: "Deal", Kind: "metric", PipelineMetric: &presentation.PipelineMetric{Field: "stage", Operation: "transition_count"}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("a current-stage grant must not expose visits", err)
	}
	cmd := pipelines.Command{Version: 1, ModelRevision: view.ModelRevision, To: "lost"}
	if _, err := r.Transition(ctx, p, ref, cmd, false); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	fCreate(t, r, admin, "Group", map[string]any{"name": "Inherited", "users": ids(p.SubjectID), "roles": ids(metadata.GeneralRoleID)})
	policy.Grants[0].FieldAccess = map[string]metadata.AccessLevel{"approved": metadata.AccessNone}
	if err := r.publishACL(ctx, admin, "Deal", policy); err != nil {
		t.Fatal(err)
	}
	cmd.ModelRevision = r.snapshot().Digest()
	for _, preview := range []bool{true, false} {
		if _, err := r.Transition(ctx, p, ref, cmd, preview); !errors.Is(err, records.ErrForbidden) || len(records.ValidationIssues(err)) > 0 {
			t.Fatal("route disclosed a private condition", err)
		}
	}
	policy.Grants[0].FieldAccess = nil
	if err := r.publishACL(ctx, admin, "Deal", policy); err != nil {
		t.Fatal(err)
	}
	cmd.ModelRevision = r.snapshot().Digest()
	view, err = r.Pipeline(ctx, p, ref, 0)
	if err != nil || len(view.Transitions) != 1 || view.Transitions[0].To != "lost" {
		t.Fatal(view, err)
	}
	schema, err = r.RecordSchema(ctx, p, "Deal")
	if err != nil || len(schema.Pipelines) != 1 || !slices.Equal(schema.Pipelines[0].StartActions, []string{"lost"}) {
		t.Fatal(schema.Pipelines, err)
	}
	if _, err := r.Transition(ctx, p, ref, cmd, false); err != nil {
		t.Fatal(err)
	}
	policy.Grants[0].Fields = []string{"name"}
	if err := r.publishACL(ctx, admin, "Deal", policy); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Pipeline(ctx, p, ref, 0); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
}

func TestPipelineHTTPWorkflowReplay(t *testing.T) {
	ctx := t.Context()
	const rule = `"from":"new","to":"lost","hooks":["afterMove"],"roles":["` + metadata.GeneralRoleID + `"],
		"automations":[{"key":"prepare","phase":"before"}],"conditions":[
			{"field":"amount","op":"eq","value":10},{"field":"approved","op":"eq","value":true}]`
	spec := strings.Replace(pipelineDeal, `"from":"new","to":"lost"`, rule, 1)
	r, pool, p := recordFixture(t, pipelineFiles(spec))
	service := &Service{sessionPool: pool}
	queue, err := service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	accounts := service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, p, "writer", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	role, err := r.Get(ctx, p, "Role", metadata.GeneralRoleID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.ChangeLink(ctx, p, "Role", role.ID, "users", records.Ref{Object: "User", ID: key.UserID}, true, role.Version); err != nil {
		t.Fatal(err)
	}
	row := fCreate(t, r, p, "Deal", map[string]any{"name": "hook"})
	handler := v1.NewRecordRouter(accounts, &recordhttp.Handler{Repository: r, Snapshot: r.snapshot})
	call := func(method, path, body, idempotency string, want int) string {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, method, "/records/Deal/"+row.ID+path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+key.Token)
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		if idempotency != "" {
			req.Header.Set("Idempotency-Key", idempotency)
		}
		reply := httptest.NewRecorder()
		handler.ServeHTTP(reply, req)
		if reply.Code != want {
			t.Fatalf("%s got %d expected %d: %s", path, reply.Code, want, reply.Body)
		}
		return reply.Body.String()
	}
	var state pipelines.State
	if err := json.Unmarshal([]byte(call("GET", "/pipeline", "", "", 200)), &state); err != nil || state.Stage != "new" {
		t.Fatal(state, err)
	}
	body := `{"version":1,"modelRevision":"` + state.ModelRevision + `","to":"lost","values":{}}`
	call("GET", "/pipeline?before=0", "", "", 400)
	call("POST", "/transition-preview", body, "preview", 400)
	call("POST", "/transition", strings.Replace(body, `"values":{}`, `"values":null`, 1), "move", 400)
	f := workflowFixture{T: t, RecordRepository: r, pool: pool, admin: p}
	f.publish("prepare", prepareDeal)
	call("POST", "/transition", body, "move", 409)
	definition := workflows.Definition{
		Label: "Moved", Object: "Deal", Scope: "record",
		// A pipeline hook and a stage update describe the same transition.
		Trigger: workflows.Trigger{Pipeline: true, Conditions: []workflows.EventCondition{
			{Events: []string{"update"}, Fields: []string{"stage"}},
		}},
		Start: "load", Nodes: map[string]workflows.Node{
			"load": {Kind: "read", Object: "Deal", ID: workflows.Binding{Ref: "context.id"}, Next: "mark"},
			"mark": {Kind: "command", Commands: []workflows.Command{{Op: "update", Object: "Deal", ID: workflows.Binding{Ref: "load.id"}, Version: workflows.Binding{Ref: "load.version"}, Values: workflows.Bindings{"note": {Ref: "context.to"}}}}, Next: "done"},
			"done": {Kind: "end"},
		},
	}
	draft, err := r.SaveWorkflow(ctx, p, "afterMove", workflows.Draft{Definition: definition})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.PublishWorkflow(ctx, p, "afterMove", draft.Revision, true); err != nil {
		t.Fatal(err)
	}
	check := func(want int) {
		t.Helper()
		var runs, visits int
		if err := pool.QueryRow(ctx, "SELECT (SELECT count(*) FROM "+workflowRuns+" WHERE key='afterMove'),(SELECT count(*) FROM "+pipelineVisits+" WHERE record_id=$1)", row.ID).Scan(&runs, &visits); err != nil || runs != want || visits != want+1 {
			t.Fatal(runs, visits, err)
		}
	}
	for _, path := range []string{"/transition-preview", "/transition"} {
		if failure := call("POST", path, body, "", 400); !strings.Contains(failure, "pipeline_transition") {
			t.Fatal("unexpected API refusal", failure)
		}
	}
	body = strings.Replace(body, `"values":{}`, `"values":{"approved":true}`, 1)
	if response := call("POST", "/transition-preview", body, "", 200); !strings.Contains(response, `"amount":10`) || !strings.Contains(response, `"reason":"unqualified"`) {
		t.Fatal("missing preparation or effect", response)
	}
	check(0)
	first := call("POST", "/transition", body, "move", 200)
	if retry := call("POST", "/transition", body, "move", 200); retry != first {
		t.Fatal(first, retry)
	}
	call("POST", "/transition", strings.Replace(body, "lost", "work", 1), "move", 409)
	check(1)
	for range 3 {
		job, err := queue.Claim(ctx, []string{workflows.JobKind}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if result, err := r.RunWorkflow(ctx, job); err != nil || !result.Committed {
			t.Fatal(result, err)
		}
	}
	saved, err := r.Get(ctx, p, "Deal", row.ID)
	if err != nil || saved.Values["note"] != "lost" || saved.Values["amount"] != int64(10) || saved.Version != 3 {
		t.Fatal(saved, err)
	}
	check(1)
}

func TestPipelineNamedSingleGraph(t *testing.T) {
	ctx := t.Context()
	spec := strings.Replace(pipelineDeal, `"pipeline":{"field":"stage",`, `"pipeline":{"field":"stage","key":"sale","label":"Sales",`, 1)
	r, _, actor := recordFixture(t, pipelineFiles(spec))
	schema, err := r.RecordSchema(ctx, actor, "Deal")
	if err != nil || len(schema.Pipelines) != 1 || schema.Pipelines[0].Label != "Sales" || schema.Pipelines[0].Key != "sale" ||
		schema.Pipelines[0].Selector != "" {
		t.Fatal(schema.Pipelines, err)
	}
	row := fCreate(t, r, actor, "Deal", map[string]any{"name": "First sale"})
	state, err := r.Pipeline(ctx, actor, records.Ref{Object: "Deal", ID: row.ID}, 0)
	if err != nil || state.Pipeline != "sale" {
		t.Fatal(state, err)
	}
}

func TestPipelineSelectionAndHistoryMetrics(t *testing.T) {
	ctx := t.Context()
	spec := strings.Replace(pipelineDeal, `"fields":{`, `"fields":{"flow":{"type":"enum","settings":{"defaultValue":"sale","options":[{"key":"sale","label":"Sales"},{"key":"support","label":"Support"}]}},`, 1)
	spec = strings.Replace(spec, `"pipeline":{"field":"stage",`, `"pipeline":{"field":"stage","selector":"flow","key":"sale",
 "alternatives":[{"key":"support","completeLabel":"Resolve","cancelLabel":"Decline","wip":1,"stages":[{"key":"work","kind":"start"},{"key":"won","kind":"success"},{"key":"lost","kind":"failure"}],
 "transitions":[{"from":"work","to":"won"},{"from":"work","to":"lost"},{"from":"lost","to":"work"}]}],`, 1)
	r, pool, p := recordFixture(t, pipelineFiles(spec))
	schema, err := r.RecordSchema(ctx, p, "Deal")
	if err != nil || len(schema.Pipelines) != 2 || schema.Pipelines[1].Start != "work" || schema.Pipelines[1].Label != "Support" || schema.Fields["flow"].Update || !schema.Fields["flow"].Create {
		t.Fatal(schema.Pipelines, schema.Fields["flow"], err)
	}
	main, other := schema.Pipelines[0], schema.Pipelines[1]
	if main.CompleteLabel != "" || main.CancelLabel != "" || !slices.Equal(main.StartActions, []string{"work", "lost"}) ||
		other.CompleteLabel != "Resolve" || other.CancelLabel != "Decline" || other.Success != "won" || other.Failure != "lost" ||
		!slices.Equal(other.StartActions, []string{"won", "lost"}) {
		t.Fatal(schema.Pipelines)
	}
	owner := fCreate(t, r, p, "Deal", map[string]any{"name": "Sale"})
	support := fCreate(t, r, p, "Deal", map[string]any{"name": "Help", "flow": "support"})
	ref := records.Ref{Object: "Deal", ID: support.ID}
	current, err := r.Pipeline(ctx, p, ref, 0)
	if err != nil || current.Pipeline != "support" || current.Stage != "work" || len(current.History) != 1 || len(current.Transitions) != 2 {
		t.Fatal(current, err)
	}
	if _, err := r.Create(ctx, p, "Deal", records.Change{Values: map[string]any{"name": "Queue", "flow": "support"}}); !errors.Is(err, pipelines.ErrWIP) {
		t.Fatal("secondary WIP", err)
	}
	if _, err := r.Update(ctx, p, "Deal", support.ID, records.Change{Version: 1, Values: map[string]any{"flow": "sale"}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("selector changed", err)
	}
	if _, err := r.Transition(ctx, p, records.Ref{Object: "Deal", ID: owner.ID}, pipelines.Command{Version: 1, ModelRevision: schema.Revision, To: "work", Values: map[string]any{"amount": 3}}, false); err != nil {
		t.Fatal("other graph shared WIP", err)
	}
	for index, to := range []string{"lost", "work", "lost"} {
		if _, err := r.Transition(ctx, p, ref, pipelines.Command{Version: int64(index + 1), ModelRevision: schema.Revision, To: to}, false); err != nil {
			t.Fatal(to, err)
		}
	}
	metric := &presentation.PipelineMetric{Operation: "transition_count", Field: "stage", Pipeline: "support"}
	d := presentation.Dataset{Object: "Deal", Kind: "metric", PipelineMetric: metric}
	query := func() presentation.DatasetPage {
		t.Helper()
		page, err := r.Analytics(ctx, p, d)
		if err != nil || page.HistoryAvailable == nil || page.HistoryComplete == nil {
			t.Fatal(page, err)
		}
		return page
	}
	page := query()
	if !*page.HistoryAvailable || !*page.HistoryComplete || len(page.Groups) != 1 || page.Groups[0].Values[0] != int64(2) || page.Groups[0].Drilldown != nil {
		t.Fatal(page)
	}
	d.Kind = "chart"
	page = query()
	if len(page.Groups) != 2 || page.Groups[0].Keys[0] != "work" || page.Groups[0].Values[0] != int64(0) || page.Groups[1].Keys[0] != "lost" || page.Groups[1].Values[0] != int64(2) {
		t.Fatal(page)
	}
	d.Kind = "metric"
	d.Query.Filter = json.RawMessage(`{"field":"name","op":"eq","value":"Sale"}`)
	page = query()
	if *page.HistoryAvailable || len(page.Groups) != 1 || page.Groups[0].Values[0] != nil {
		t.Fatal(page)
	}
	d.Query.Filter = nil
	d.RecordID = owner.ID
	if *query().HistoryAvailable {
		t.Fatal("unrelated card leaked into metric")
	}
	d.RecordID = support.ID
	// Two visits to work, separated by a visit to a terminal stage. The
	// second work interval crosses the exclusive end of the cohort.
	_, err = pool.Exec(ctx, `WITH periods AS (SELECT visit_id, (row_number() OVER (ORDER BY visit_id)-1)::integer AS n FROM `+pipelineVisits+` WHERE record_id=$1)
 UPDATE `+pipelineVisits+` v SET entered_at='2024-01-01 00:00:00Z'::timestamptz+interval '1 second'*(ARRAY[0,10,20,40])[n+1],
 exited_at='2024-01-01 00:00:00Z'::timestamptz+interval '1 second'*(ARRAY[10,20,40,NULL])[n+1] FROM periods p WHERE p.visit_id=v.visit_id`, support.ID)
	if err != nil {
		t.Fatal(err)
	}
	metric.Stage = "work"
	metric.From = "2024-01-01T03:00:00+03:00"
	metric.To = "2024-01-01T00:00:21Z"
	for op, want := range map[string]string{"stage_duration_total": "30", "stage_duration_avg": "15"} {
		metric.Operation = op
		page = query()
		if got, ok := page.Groups[0].Values[0].(string); !ok || !strings.HasPrefix(got, want+".") {
			t.Fatal(op, page)
		}
	}
	metric.To = "2024-01-01T00:00:20Z"
	if got := query().Groups[0].Values[0]; !strings.HasPrefix(got.(string), "10.") {
		t.Fatal(got)
	}
	if _, err := pool.Exec(ctx, `UPDATE `+pipelineVisits+` SET origin='activation' WHERE record_id=$1 AND origin='create'`, support.ID); err != nil {
		t.Fatal(err)
	}
	metric.From = ""
	page = query()
	if *page.HistoryComplete || page.Groups[0].Values[0] != nil {
		t.Fatal("baseline counted as duration", page)
	}
	metric.Operation = "transition_count"
	if query().Groups[0].Values[0] != nil {
		t.Fatal("baseline counted as known zero")
	}
	metric.Pipeline = ""
	if _, err := r.Analytics(ctx, p, d); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("missing pipeline", err)
	}
}

func TestPipelineVisitUpgradePreservesExistingHistory(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, pipelineFiles(pipelineDeal))
	row := fCreate(t, r, p, "Deal", map[string]any{"name": "Earlier installation"})
	ref := records.Ref{Object: "Deal", ID: row.ID}
	before, err := r.Pipeline(ctx, p, ref, 0)
	if err != nil || len(before.History) != 1 {
		t.Fatal(before, err)
	}
	if _, err := pool.Exec(ctx, "ALTER TABLE "+pipelineVisits+" DROP COLUMN origin, DROP COLUMN pipeline_key"); err != nil {
		t.Fatal(err)
	}
	db := &Service{sessionPool: pool}
	if err := db.VerifyCatalog(ctx, r.snapshot()); !errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("old visit store accepted without migration", err)
	}
	if err := db.PublishCatalog(ctx, r.snapshot(), false); err != nil {
		t.Fatal(err)
	}
	if err := db.VerifyCatalog(ctx, r.snapshot()); err != nil {
		t.Fatal(err)
	}
	after, err := r.Pipeline(ctx, p, ref, 0)
	if err != nil || len(after.History) != 1 || after.History[0].Stage != "new" || !after.History[0].EnteredAt.Equal(before.History[0].EnteredAt) {
		t.Fatal(after, err)
	}
	page, err := r.Analytics(ctx, p, presentation.Dataset{Object: "Deal", Kind: "metric", PipelineMetric: &presentation.PipelineMetric{Field: "stage", Operation: "transition_count"}})
	if err != nil || page.HistoryComplete == nil || *page.HistoryComplete || len(page.Groups) != 1 || page.Groups[0].Values[0] != nil {
		t.Fatal(page, err)
	}
}

func TestPipelineDisableAndRestoreRoute(t *testing.T) {
	ctx := t.Context()
	const route = `"from":"new","to":"lost"`
	r, pool, admin := recordFixture(t, pipelineFiles(pipelineDeal))
	row := fCreate(t, r, admin, "Deal", map[string]any{"name": "Existing card"})
	ref := records.Ref{Object: "Deal", ID: row.ID}
	cmd := pipelines.Command{Version: row.Version, ModelRevision: r.snapshot().Digest(), To: "lost"}
	if _, err := r.Transition(ctx, admin, ref, cmd, true); err != nil {
		t.Fatal(err)
	}
	db := &Service{sessionPool: pool}
	publish := func(spec string) *RecordRepository {
		t.Helper()
		c, err := metadata.Load(resources.Factory(), pipelineFiles(spec))
		if err != nil {
			t.Fatal(err)
		}
		if err := db.PublishCatalog(ctx, c, false); err != nil {
			t.Fatal(err)
		}
		db.PrepareRecordModel(c)
		return db.Records(func() *metadata.Catalog { return c })
	}
	off := publish(strings.Replace(pipelineDeal, route, route+`,"disabled":true`, 1))
	if _, err := off.Transition(ctx, admin, ref, cmd, false); !errors.Is(err, pipelines.ErrModelRevision) {
		t.Fatal("preview from the older graph must expire", err)
	}
	state, err := off.Pipeline(ctx, admin, ref, 0)
	if err != nil || len(state.Transitions) != 1 || state.Transitions[0].To != "work" {
		t.Fatal(state, err)
	}
	cmd.ModelRevision = state.ModelRevision
	for _, preview := range []bool{true, false} {
		if _, err := off.Transition(ctx, admin, ref, cmd, preview); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("disabled transition", err)
		}
	}
	saved, err := off.Get(ctx, admin, ref.Object, ref.ID)
	if err != nil || saved.Version != row.Version || saved.Values["stage"] != "new" || saved.Values["reason"] != nil {
		t.Fatal(saved, err)
	}
	on := publish(pipelineDeal)
	cmd.ModelRevision = on.snapshot().Digest()
	moved, err := on.Transition(ctx, admin, ref, cmd, false)
	if err != nil || moved.Values["stage"] != "lost" || moved.Values["reason"] != "unqualified" {
		t.Fatal(moved, err)
	}
	cmd.Version, cmd.To = moved.Version, "new"
	if reopened, err := on.Transition(ctx, admin, ref, cmd, false); err != nil || reopened.Values["stage"] != "new" {
		t.Fatal(reopened, err)
	}
}

func TestPipelineTransitionConditions(t *testing.T) {
	ctx := t.Context()
	spec := strings.NewReplacer(
		`"kind":"failure"`, `"kind":"failure","entry":[{"field":"amount","op":"gt","value":5}]`,
		`"from":"new","to":"lost"`, `"from":"new","to":"lost","conditions":[{"field":"reason","op":"eq","value":"unqualified"}]`,
		`"from":"work","to":"lost"`, `"from":"work","to":"lost","conditions":[{"field":"reason","op":"eq","value":"refused"}]`,
	).Replace(pipelineDeal)
	r, pool, admin := recordFixture(t, pipelineFiles(spec))
	configure := func(entry, exit bool) *RecordRepository {
		db := &Service{sessionPool: pool}
		db.ConfigureKanban(records.KanbanCapabilities{EntryConditions: entry, ExitConditions: exit})
		return db.Records(r.snapshot)
	}
	all := configure(true, true)
	row := fCreate(t, r, admin, "Deal", map[string]any{"name": "Order", "amount": 1})
	ref := records.Ref{Object: "Deal", ID: row.ID}
	cmd := pipelines.Command{Version: 1, ModelRevision: r.snapshot().Digest(), To: "work"}
	if _, err := all.Transition(ctx, admin, ref, cmd, false); err != nil {
		t.Fatal(err)
	}
	cmd.Version, cmd.To = 2, "lost"
	check := func(repo *RecordRepository, codes ...string) {
		t.Helper()
		for _, preview := range []bool{true, false} {
			_, err := repo.Transition(ctx, admin, ref, cmd, preview)
			issues := records.ValidationIssues(err)
			if len(issues) != len(codes) {
				t.Fatalf("preview %v: want %v, got %+v, %v", preview, codes, issues, err)
			}
			for i, issue := range issues {
				if issue.Field != "stage" || issue.Code != codes[i] {
					t.Fatal(issues)
				}
			}
		}
	}
	check(all, "pipeline_exit", "pipeline_transition", "pipeline_entry")
	check(configure(false, true), "pipeline_exit", "pipeline_transition")
	check(configure(true, false), "pipeline_transition", "pipeline_entry")
	check(configure(false, false), "pipeline_transition")
	cmd.Values = map[string]any{"approved": true, "reason": "refused", "amount": 6}
	if _, err := all.Transition(ctx, admin, ref, cmd, false); err != nil {
		t.Fatal(err)
	}
	cmd.Version, cmd.To, cmd.Values = 3, "new", nil
	if _, err := all.Transition(ctx, admin, ref, cmd, false); err != nil {
		t.Fatal(err)
	}
	cmd.Version, cmd.To = 4, "lost"
	got, err := all.Transition(ctx, admin, ref, cmd, false)
	if err != nil || got.Values["reason"] != "unqualified" || got.Version != 5 {
		t.Fatal(got, err)
	}
}

func TestPipelineTransitionTaskCompletion(t *testing.T) {
	ctx := t.Context()
	const rule = `"from":"new","to":"won","conditions":[{"field":"name","op":"eq","value":"Ready"}],"automations":[{"key":"notify","phase":"after"}]`
	f := columnWorkflowFixture(t, strings.Replace(scheduledDeal, `"from":"new","to":"won"`, rule, 1))
	f.publish("notify", notifyDeal)
	actor := f.admin
	type values = map[string]any
	source := fCreate(t, f.RecordRepository, actor, "Deal", values{"name": "Ready"})
	ref := records.Ref{Object: "Deal", ID: source.ID}
	page, err := f.TaskWorkspace(ctx, actor, tasks.Query{Scope: "root", Object: "Deal", ID: source.ID})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	root := page.Items[0]
	board := fCreate(t, f.RecordRepository, actor, "TaskBoard", values{"name": "Delivery", "requireOutcome": true})
	root, err = f.Update(ctx, actor, "Task", root.ID, records.Change{Version: root.Version, Values: values{"boardId": board.ID}})
	if err != nil {
		t.Fatal(err)
	}
	cmd := pipelines.Command{ModelRevision: f.snapshot().Digest(), Version: source.Version, To: "won"}
	reject := func(preview bool, code string) {
		t.Helper()
		_, err := f.Transition(ctx, actor, ref, cmd, preview)
		if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != code {
			t.Fatal(code, issues, err)
		}
		if state, err := f.Pipeline(ctx, actor, ref, 0); err != nil || state.Version != source.Version || state.Stage != "new" || len(state.History) != 1 {
			t.Fatal(state, err)
		}
		if runs, err := f.WorkflowRuns(ctx, actor, "notify", "", 10); err != nil || len(runs.Items) != 0 {
			t.Fatal("premature notification", runs, err)
		}
	}
	reject(true, "task_outcome")
	reject(false, "task_outcome")
	if _, err = f.Update(ctx, actor, "Task", root.ID, records.Change{Version: root.Version, Values: values{"outcome": "Ready to deliver"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.Transition(ctx, actor, ref, cmd, true); err != nil {
		t.Fatal(err)
	}
	child := fCreate(t, f.RecordRepository, actor, "Task", values{"name": "Check", "parentTaskId": root.ID})
	reject(false, "task_open_subtasks")
	reject(true, "task_open_subtasks")
	if _, err := f.Update(ctx, actor, "Task", child.ID, records.Change{Version: child.Version, Values: values{"status": "completed"}}); err != nil {
		t.Fatal(err)
	}
	if saved, err := f.Transition(ctx, actor, ref, cmd, false); err != nil || saved.Values["stage"] != "won" {
		t.Fatal(saved, err)
	}
	if task, err := f.Get(ctx, actor, "Task", root.ID); err != nil || task.Values["status"] != "completed" || task.Values["outcome"] != "Ready to deliver" {
		t.Fatal(task, err)
	}
	if runs, err := f.WorkflowRuns(ctx, actor, "notify", "", 10); err != nil || len(runs.Items) != 1 {
		t.Fatal(runs, err)
	}
}

func TestPipelineTransitionWorkflowCommand(t *testing.T) {
	ctx := t.Context()
	const rule = `"from":"new","to":"work","conditions":[{"field":"approved","op":"eq","value":true}],"automations":[{"key":"prepare","phase":"before"},{"key":"notify","phase":"after"}]`
	f := columnWorkflowFixture(t, strings.Replace(pipelineDeal, `"from":"new","to":"work"`, rule, 1))
	f.publish("prepare", prepareDeal)
	f.publish("notify", notifyDeal)
	f.publish("accept", `{"label":"Accept","object":"Deal","scope":"record","placements":["button"],"start":"move","nodes":{
		"move":{"kind":"command","commands":[{"op":"transition","object":"Deal","to":"work","id":{"ref":"context.id"},"version":{"ref":"context.version"}}]}}}`)
	for _, approved := range []bool{false, true} {
		row := fCreate(t, f.RecordRepository, f.admin, "Deal", map[string]any{"name": "Pending", "approved": approved})
		run, err := f.StartWorkflow(ctx, f.admin, "accept", "run", workflows.Input{ID: row.ID}, row.ID)
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		current, err := f.Get(ctx, f.admin, "Deal", row.ID)
		if err != nil {
			t.Fatal(err)
		}
		status := f.run(run.ID).Status
		if !approved {
			if status != "failed" || current.Version != 1 || current.Values["stage"] != "new" || current.Values["amount"] != nil {
				t.Fatal("action bypassed conditions", status, current)
			}
		} else if status != "completed" || current.Version != 3 || current.Values["stage"] != "work" || current.Values["amount"] != int64(10) || current.Values["name"] != "work" {
			t.Fatal("unexpected preparation or follow-up", status, current)
		}
	}
}
