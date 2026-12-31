package postgres

import (
	"errors"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
	wf "mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestActionDispatchReceipt(t *testing.T) {
	accepted := acceptedAction{Revision: 4, Targets: []acceptedTarget{{
		ActionLaunch: wf.ActionLaunch{ID: records.NewID(), Version: 6, Outgoing: true},
	}}}
	api, browser := accepted.receipt(false), accepted.receipt(true)
	if api.Launches != nil || browser.Launches == nil || len(*browser.Launches) != 1 ||
		(*browser.Launches)[0] != accepted.Targets[0].ActionLaunch || api.ID != browser.ID {
		t.Fatal("incorrect single destination receipt", api, browser)
	}
}

func TestActionDispatchReplay(t *testing.T) {
	f := watchOutgoing(workflowDB(t))
	ctx := t.Context()
	edit := wf.ActionEdit{Settings: wf.ActionSettings{
		Label: "Send", Object: "Note", Scope: "record", Placements: []string{"button", "api"},
	}}
	action, err := f.SaveAction(ctx, f.admin, "send", edit)
	if err != nil {
		t.Fatal(err)
	}
	action.Settings.Label = "Send now"
	action, err = f.SaveAction(ctx, f.admin, "send", action.ActionEdit)
	if err != nil {
		t.Fatal(err)
	}
	const handler = `{"label":"Listener","object":"Note","scope":"record","actionKey":"send","start":"done","nodes":{"done":{"kind":"end"}}}`
	one := f.publish("first", handler)
	f.publish("second", handler)
	rule := f.createRule(strings.Replace(outgoingInput, `"trigger":{"events":["create"]}`, `"actionKey":"send","trigger":{}`, 1))
	row := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Test"})
	input := wf.Input{ID: row.ID}
	actions, err := f.WorkflowActions(ctx, f.admin)
	if err != nil || len(actions) != 1 || actions[0].Key != "send" || actions[0].Disabled || actions[0].Outgoing || actions[0].Version != action.Revision {
		t.Fatal("expected one action for three subscribers", actions, err)
	}
	var wakes atomic.Int32
	launch := f.RecordRepository.WithWorkflowWake(func() { wakes.Add(1) }).StartWorkflow
	preview, err := launch(ctx, f.admin, "send", "preview", input, "")
	if err != nil || preview.ID != "" || preview.Version != action.Revision || preview.Launches != nil {
		t.Fatal(preview, err)
	}
	if _, err = launch(ctx, f.admin, "send", "run", wf.Input{}, "bad"); err == nil {
		t.Fatal("record was required")
	}
	if wakes.Load() != 0 {
		t.Fatal("preview or rejected launch woke the dispatcher")
	}
	f.receive(0)
	if runs, err := f.WorkflowRuns(ctx, f.admin, "", "", 10); err != nil || len(runs.Items) != 0 {
		t.Fatal(runs, err)
	}

	// Both calls race for the same key. Each listener may run only once.
	var wg sync.WaitGroup
	var receipts [2]wf.Receipt
	var failures [2]error
	for i := range receipts {
		wg.Go(func() { receipts[i], failures[i] = launch(ctx, f.admin, "send", "run", input, "once") })
	}
	wg.Wait()
	if wakes.Load() != 1 {
		t.Fatalf("expected one wake for the committed batch, got %d", wakes.Load())
	}
	receipt := receipts[0]
	if failures[0] != nil || failures[1] != nil || !reflect.DeepEqual(receipt, receipts[1]) || receipt.Launches == nil ||
		len(*receipt.Launches) != 3 || receipt.Version != action.Revision {
		t.Fatal(receipts, failures)
	}
	launches := *receipt.Launches
	if receipt.ID != launches[0].ID || launches[0].Version != one.Published || launches[0].Outgoing || launches[1].Outgoing || !launches[2].Outgoing ||
		launches[2].Version != rule.Revision || !records.ValidID(launches[2].ID) {
		t.Fatal(launches)
	}
	f.drain()
	if got := f.record("action"); got.ID != row.ID {
		t.Fatal(got)
	}
	if _, err = f.PublishWorkflow(ctx, f.admin, "first", one.Revision, false); err != nil {
		t.Fatal(err)
	}
	if err = f.DeleteOutgoing(ctx, f.admin, rule.ID, rule.Revision); err != nil {
		t.Fatal(err)
	}
	f.publish("third", handler)
	replay, err := f.StartWorkflow(ctx, f.admin, "send", "run", input, "once")
	if err != nil || !reflect.DeepEqual(replay, receipt) {
		t.Fatal("subscriber changes altered the original receipt", replay, err)
	}
	if _, err = f.StartWorkflow(ctx, f.admin, "send", "run", wf.Input{ID: records.NewID()}, "once"); !errors.Is(err, records.ErrReplayKeyConflict) {
		t.Fatal(err)
	}
	f.receive(0)
	if runs, err := f.WorkflowRuns(ctx, f.admin, "", "", 10); err != nil || len(runs.Items) != 2 {
		t.Fatal(runs, err)
	}
	if f.run(launches[0].ID).Process != "first" || f.run(launches[1].ID).Process != "second" {
		t.Fatal(launches)
	}
}

func TestActionDispatchAPIGrants(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	q, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, admin, q}
	accounts := r.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Reader", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Reader", "key": "reader", "users": []any{map[string]any{"id": key.UserID}}})
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	settings := wf.ActionSettings{Label: "Review", Scope: "object", Object: "Note", Placements: []string{"api", "button"},
		Parameters: wf.Parameters{"value": {Kind: "text", Label: "Value", Required: true}}}
	if _, err := f.SaveAction(ctx, admin, "review", wf.ActionEdit{Settings: settings}); err != nil {
		t.Fatal(err)
	}
	if actions, err := f.WorkflowActions(ctx, api); err != nil || len(actions) != 0 {
		t.Fatal("unbound action exposed to API", actions, err)
	}
	const viewer = `{"label":"Read","object":"Note","scope":"object","actionKey":"review","start":"done","nodes":{"done":{"kind":"end"}}}`
	const writer = `{"label":"Write","object":"Note","scope":"object","actionKey":"review","start":"add","nodes":{
	"add":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"literal":"Should not run"}}}],"next":"done"},"done":{"kind":"end"}}}`
	f.publish("write", writer)
	if items, err := f.WorkflowActions(ctx, api); err != nil || len(items) != 0 {
		t.Fatal("action exposed an unauthorized subscriber", items, err)
	}
	f.publish("read", viewer)
	actions, err := f.WorkflowActions(ctx, api)
	if err != nil || len(actions) != 1 || actions[0].Disabled || !actions[0].Parameters["value"].Required {
		t.Fatal(actions, err)
	}
	if _, err := f.StartWorkflow(ctx, api, "review", "preview", wf.Input{}, ""); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("required action input omitted", err)
	}
	input := wf.Input{Values: map[string]any{"value": "Test"}}
	receipt, err := f.StartWorkflow(ctx, api, "review", "run", input, "review")
	if err != nil || receipt.Launches != nil || !records.ValidID(receipt.ID) {
		t.Fatal(receipt, err)
	}
	f.drain()
	if len(f.rows()) != 0 || f.run(receipt.ID).Process != "read" {
		t.Fatal("inaccessible writer executed")
	}
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.StartWorkflow(ctx, api, "review", "run", input, "review"); !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) {
		t.Fatal("replayed after losing access", err)
	}
}

func TestActionDispatchRechecksPublicationAndReplaysBoundInput(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	const graph = `{"label":"Compute","object":"Note","scope":"record","placements":["button"],"parameters":{"amount":{"kind":"decimal","required":true}},"start":"done","nodes":{"done":{"kind":"end"}}}`
	first := f.publish("compute", graph)
	row := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Initial"})
	input := wf.Input{ID: row.ID, InputBindings: wf.Bindings{"amount": {Expression: "1 / (2 - {context.version})"}}}
	preview, err := f.StartWorkflow(ctx, f.admin, "compute", "preview", input, "")
	if err != nil || preview.Version != first.Published {
		t.Fatal("preview", preview, err)
	}
	second := f.publish("compute", strings.Replace(graph, "Compute", "Revised", 1))
	receipt, err := f.StartWorkflow(ctx, f.admin, "compute", "run", input, "retry")
	if err != nil || receipt.Version != second.Published {
		t.Fatal("stale preview pinned a version", receipt, err)
	}
	if _, err = f.Update(ctx, f.admin, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"name": "Changed"}}); err != nil {
		t.Fatal(err)
	}
	if _, err = f.StartWorkflow(ctx, f.admin, "compute", "preview", input, ""); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("new evaluation should divide by zero", err)
	}
	replay, err := f.StartWorkflow(ctx, f.admin, "compute", "run", input, "retry")
	if err != nil || !reflect.DeepEqual(replay, receipt) {
		t.Fatal("re-evaluated a previously accepted input", replay, err)
	}
}
