package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	wf "mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

type workflowFixture struct {
	*testing.T
	*RecordRepository
	pool  *pgxpool.Pool
	admin iam.Principal
	queue *JobRepository
}

func workflowDB(t *testing.T) *workflowFixture {
	t.Helper()
	r, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"},"due":{"type":"datetime"},"qty":{"type":"integer"}}}`)}})
	q, err := (&Service{sessionPool: pool}).OpenJobs(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	return &workflowFixture{t, r, pool, p, q}
}

func (f *workflowFixture) publish(key, raw string) wf.Draft {
	f.Helper()
	var d wf.Definition
	if err := json.Unmarshal([]byte(raw), &d); err != nil {
		f.Fatal(err)
	}
	current, err := f.WorkflowDraft(f.Context(), f.admin, key)
	if err != nil && !errors.Is(err, records.ErrNotFound) {
		f.Fatal(err)
	}
	draft, err := f.SaveWorkflow(f.Context(), f.admin, key, wf.Draft{Revision: current.Revision, Definition: d})
	if err != nil {
		f.Fatal(err)
	}
	result, err := f.PublishWorkflow(f.Context(), f.admin, key, draft.Revision, true)
	if err != nil || result.Published != draft.Revision {
		f.Fatal(key, result.Published, err)
	}
	return result
}

func (f *workflowFixture) run(id string) wf.Run {
	f.Helper()
	run, err := f.WorkflowRun(f.Context(), f.admin, id)
	if err != nil {
		f.Fatal(err)
	}
	return run
}

func (f *workflowFixture) drain() {
	f.Helper()
	for range 64 {
		j, err := f.queue.Claim(f.Context(), []string{wf.JobKind}, time.Minute)
		if errors.Is(err, jobs.ErrEmpty) {
			return
		}
		if err != nil {
			f.Fatal(err)
		}
		step, err := f.RunWorkflow(f.Context(), j)
		if err != nil || !step.Committed {
			f.Fatal(string(j.Payload), err)
		}
	}
	f.Fatal("unbounded execution")
}

func (f *workflowFixture) rows() []records.Row {
	f.Helper()
	rows, err := f.List(f.Context(), f.admin, "Note", records.ListOptions{Limit: 200})
	if err != nil {
		f.Fatal(err)
	}
	return rows
}

type scriptedDestination struct {
	ids    []string
	bodies []string
}

func (*scriptedDestination) CheckDestination(context.Context, access.Principal, string) error {
	return nil
}

func (d *scriptedDestination) SendWorkflow(_ context.Context, _ access.Principal, _, id string, payload wf.HTTPPayload) error {
	d.ids = append(d.ids, id)
	d.bodies = append(d.bodies, string(payload.Body))
	if len(d.ids) == 1 {
		return context.DeadlineExceeded
	}
	return nil
}

const noteChild = `{"label":"Line","object":"Note","scope":"object","parameters":{"label":{"kind":"text","required":true}},"start":"add","nodes":{
 "add":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"ref":"input.label"}}}],"next":"done"},
 "done":{"kind":"end"}}}`

func TestWorkflowResumeRechecksPublishedDestination(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.RecordRepository = f.WithWorkflowTransport(&scriptedDestination{})
	live := f.publish("send", fmt.Sprintf(`{"label":"Notify","object":"Note","scope":"object","start":"send","nodes":{
	"send":{"kind":"http","destination":%q,"next":"done"},"done":{"kind":"end"}}}`, records.NewID()))
	off, err := f.PublishWorkflow(ctx, f.admin, "send", live.Revision, false)
	if err != nil {
		t.Fatal(err)
	}
	delete(off.Definition.Nodes, "send")
	off.Definition.Start = "done"
	draft, err := f.SaveWorkflow(ctx, f.admin, "send", off)
	if err != nil {
		t.Fatal(err)
	}
	f.RecordRepository = f.WithWorkflowTransport(nil)
	_, err = f.ResumeWorkflow(ctx, f.admin, "send", draft.Revision, draft.PreviousVersion)
	var issue *wf.Issue
	if !errors.As(err, &issue) || issue.Node != "send" || issue.Input != "destination" {
		t.Fatal("resumed an unavailable destination", err)
	}
	fresh, err := f.PublishWorkflow(ctx, f.admin, "send", draft.Revision, true)
	if err != nil || fresh.Published != draft.Revision || fresh.PreviousVersion != 0 {
		t.Fatal("could not publish edited draft", fresh, err)
	}
}

func TestWorkflowDurableStepsAndVersionedCalls(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	transport := &scriptedDestination{}
	f.RecordRepository = f.WithWorkflowTransport(transport)
	f.publish("line", noteChild)
	f.publish("offer", fmt.Sprintf(`{"label":"Offer","object":"Note","scope":"object","placements":["button"],"parameters":{"lines":{"kind":"text[]","required":true}},"start":"add","nodes":{
 "add":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"literal":"Proposal"},"qty":{"literal":2}}}],"next":"fetch"},
 "fetch":{"kind":"read","object":"Note","id":{"ref":"add.id"},"fields":["qty"],"next":"check"},
 "check":{"kind":"condition","test":{"expression":"{fetch.qty} > 1"},"next":"batch","else":"done"},
 "batch":{"kind":"foreach","items":{"ref":"input.lines"},"limit":5,"process":"line","with":{"label":{"ref":"loop.item"}},"next":"send"},
 "send":{"kind":"http","destination":%q,"with":{"total":{"expression":"{fetch.qty} * 2"}},"next":"review"},
 "review":{"kind":"approval","assignee":{"ref":"context.actor"},"next":"rename","else":"done"},
 "rename":{"kind":"command","commands":[{"op":"update","object":"Note","id":{"ref":"add.id"},"version":{"ref":"fetch.version"},"values":{"name":{"literal":"Accepted"}}}],"next":"done"},
 "done":{"kind":"end"}}}`, records.NewID()))
	in := wf.Input{Values: map[string]any{"lines": []any{"One", "Two"}}}
	if _, err := f.StartWorkflow(ctx, f.admin, "offer", "preview", wf.Input{}, ""); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("missing input", err)
	}
	preview, err := f.StartWorkflow(ctx, f.admin, "offer", "preview", in, "")
	if err != nil || preview.ID != "" || len(f.rows()) != 0 {
		t.Fatal(preview, err)
	}
	var receipts [2]wf.Receipt
	var wg sync.WaitGroup
	for i := range receipts {
		wg.Go(func() {
			var err error
			receipts[i], err = f.StartWorkflow(ctx, f.admin, "offer", "run", in, "same-request")
			if err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if receipts[0] != receipts[1] || receipts[0].ID == "" {
		t.Fatal("concurrent replay", receipts)
	}
	id := receipts[0].ID
	if _, err := f.StartWorkflow(ctx, f.admin, "offer", "run", wf.Input{Values: map[string]any{"lines": []any{}}}, "same-request"); !errors.Is(err, records.ErrReplayKeyConflict) {
		t.Fatal(err)
	}
	// Publication after the start cannot change the call target or the next node.
	for _, key := range []string{"line", "offer"} {
		f.publish(key, `{"label":"Replacement","object":"Note","scope":"object","start":"done","nodes":{"done":{"kind":"end"}}}`)
	}
	// A lost receipt remains retryable after the action is replaced. Do not
	// bind the original inputs to a newer version or enqueue a second run.
	replayed, err := f.StartWorkflow(ctx, f.admin, "offer", "run", in, "same-request")
	if err != nil || replayed != receipts[0] {
		t.Fatal("replay after publication", replayed, err)
	}
	f.drain()
	run := f.run(id)
	if len(transport.ids) != 1 || run.Status != "running" || run.Node != "send" || run.History[len(run.History)-1].Status != "unknown" || len(f.rows()) != 3 {
		t.Fatal(run, transport.ids)
	}
	// Simulate a daemon restart with no in-memory state, then release the retry.
	f.RecordRepository = (&Service{sessionPool: f.pool}).Records(f.snapshot).WithWorkflowTransport(transport)
	if _, err := f.pool.Exec(ctx, "UPDATE mpcrm_jobs.jobs SET due=now() WHERE kind=$1 AND state='queued'", wf.JobKind); err != nil {
		t.Fatal(err)
	}
	f.drain()
	inbox, err := f.WorkflowInbox(ctx, f.admin)
	if err != nil || len(inbox) != 1 || inbox[0].ID != id || inbox[0].Version != 1 || inbox[0].Node != "review" || len(transport.ids) != 2 || transport.ids[0] != transport.ids[1] || !slices.Equal(transport.bodies, []string{`{"total":"4"}`, `{"total":"4"}`}) {
		t.Fatal(inbox, transport, err)
	}
	a := wf.Answer{Node: "review", Values: map[string]any{"approved": true}}
	if err := f.RespondWorkflow(ctx, access.Principal{SubjectID: records.NewID()}, id, "answer", a); err == nil {
		t.Fatal("stranger approved")
	}
	if err := f.RespondWorkflow(ctx, f.admin, id, "answer", a); err != nil {
		t.Fatal(err)
	}
	if err := f.RespondWorkflow(ctx, f.admin, id, "answer", a); err == nil {
		t.Fatal("duplicate approval")
	}
	f.drain()
	rows := f.rows()
	if len(rows) != 3 || !slices.ContainsFunc(rows, func(row records.Row) bool { return row.Values["name"] == "Accepted" && row.Version == 2 }) || f.run(id).Status != "completed" {
		t.Fatal(rows, f.run(id))
	}
}

func TestWorkflowRollbackFormTimersAndCancellation(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("group", `{"label":"Atomic","object":"Note","scope":"object","placements":["button"],"start":"both","nodes":{
 "both":{"kind":"compound-command","commands":[{"op":"create","object":"Note","values":{"name":{"literal":"Uncommitted"}}},{"op":"create","object":"Note","values":{}}],"next":"end"},
 "end":{"kind":"end"}}}`)
	result, err := f.StartWorkflow(ctx, f.admin, "group", "run", wf.Input{}, "atomic")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	if f.run(result.ID).Status != "failed" || len(f.rows()) != 0 {
		t.Fatal(f.rows(), f.run(result.ID))
	}
	if err := f.RespondWorkflow(ctx, f.admin, result.ID, "retry", wf.Answer{}); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if len(f.rows()) != 0 || len(f.run(result.ID).History) != 3 {
		t.Fatal(f.run(result.ID))
	}
	f.publish("later", `{"label":"Delay","object":"Note","scope":"object","placements":["button"],"start":"delay","nodes":{
 "delay":{"kind":"wait","seconds":3600,"next":"edit"},
 "edit":{"kind":"form","assignee":{"ref":"context.actor"},"form":{"name":{"kind":"text","required":true}},"next":"make"},
 "make":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"ref":"edit.name"}}}],"next":"end"},
 "end":{"kind":"end"}}}`)
	for i := range 2 {
		r, err := f.StartWorkflow(ctx, f.admin, "later", "run", wf.Input{}, fmt.Sprint(i))
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		if run := f.run(r.ID); run.Status != "waiting" || run.WakeAt == nil {
			t.Fatal(run)
		}
		if i == 0 {
			if err := f.RespondWorkflow(ctx, f.admin, r.ID, "cancel", wf.Answer{}); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := f.pool.Exec(ctx, "UPDATE mpcrm_jobs.jobs SET due=now() WHERE kind=$1 AND state='queued'", wf.JobKind); err != nil {
			t.Fatal(err)
		}
		f.drain()
		if i == 0 {
			if f.run(r.ID).Status != "cancelled" {
				t.Fatal(f.run(r.ID))
			}
			continue
		}
		a := wf.Answer{Node: "edit", Values: map[string]any{"name": false}}
		if err := f.RespondWorkflow(ctx, f.admin, r.ID, "answer", a); !errors.Is(err, records.ErrInvalid) {
			t.Fatal(err)
		}
		a.Values["name"] = "Saved"
		if err := f.RespondWorkflow(ctx, f.admin, r.ID, "answer", a); err != nil {
			t.Fatal(err)
		}
		f.drain()
		if f.run(r.ID).Status != "completed" || len(f.rows()) != 1 {
			t.Fatal(f.run(r.ID))
		}
	}
}

func TestWorkflowNamedActionInputsAcrossRestart(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("note", noteChild)
	action := wf.ActionEdit{Process: "note", Settings: wf.ActionSettings{
		Label: "Add", Object: "Note", Scope: "object", Placements: []string{"button", "api"},
		Parameters: wf.Parameters{"label": {Kind: "text"}},
	}}
	if _, err := f.SaveAction(ctx, f.admin, "add", action); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("accepted weaker input contract", err)
	}
	action.Settings.Parameters["label"] = wf.Parameter{Kind: "text", Required: true, Label: "Name"}
	created, err := f.SaveAction(ctx, f.admin, "add", action)
	if err != nil {
		t.Fatal(err)
	}
	input := wf.Input{Values: map[string]any{"label": "First"}}
	receipt, err := f.StartWorkflow(ctx, f.admin, "add", "run", input, "create")
	if err != nil {
		t.Fatal(err)
	}

	f.RecordRepository = (&Service{sessionPool: f.pool}).Records(f.snapshot)
	reopened, err := f.ManagedAction(ctx, f.admin, "add")
	if err != nil || reopened.Revision != created.Revision || reopened.Settings.Parameters["label"].Label != "Name" {
		t.Fatal(reopened, err)
	}
	f.publish("note", `{"label":"New","object":"Note","scope":"object","parameters":{"label":{"kind":"integer","required":true}},
		"start":"done","nodes":{"done":{"kind":"end"}}}`)
	if visible, err := f.WorkflowActions(ctx, f.admin); err != nil || len(visible) != 0 {
		t.Fatal("advertised an incompatible action", visible, err)
	}
	if _, err := f.StartWorkflow(ctx, f.admin, "add", "run", input, "another"); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	replayed, err := f.StartWorkflow(ctx, f.admin, "add", "run", input, "create")
	if err != nil || replayed != receipt {
		t.Fatal(replayed, err)
	}
	f.drain()
	if rows := f.rows(); len(rows) != 1 || rows[0].Values["name"] != "First" {
		t.Fatal("expected one write through the original version", rows)
	}
}

func TestWorkflowSelectionButtonUsesPublishedInputs(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("note", noteChild)
	target := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Selected"})
	edit := wf.ActionEdit{Process: "note", Settings: wf.ActionSettings{
		Label: "Check selected", Object: "Note", Scope: "selection", Placements: []string{"button"},
	}}
	if _, err := f.SaveAction(ctx, f.admin, "check", edit); err != nil {
		t.Fatal(err)
	}
	actions, err := f.WorkflowActions(ctx, f.admin)
	if err != nil || len(actions) != 1 || actions[0].Scope != "selection" || !actions[0].Parameters["label"].Required {
		t.Fatal(actions, err)
	}
	input := wf.Input{IDs: []string{target.ID}}
	if _, err := f.StartWorkflow(ctx, f.admin, "check", "preview", input, ""); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("missing workflow input", err)
	}
	input.Values = map[string]any{"label": "Checked"}
	if _, err := f.StartWorkflow(ctx, f.admin, "check", "preview", input, ""); err != nil {
		t.Fatal(err)
	}
	input.IDs = append(input.IDs, records.NewID())
	if _, err := f.StartWorkflow(ctx, f.admin, "check", "run", input, "changed"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("expanded the selection with an unavailable record", err)
	}
	input.IDs = input.IDs[:1]
	receipt, err := f.StartWorkflow(ctx, f.admin, "check", "run", input, "selection")
	if err != nil {
		t.Fatal(err)
	}
	replay, err := f.StartWorkflow(ctx, f.admin, "check", "run", input, "selection")
	if err != nil || replay != receipt {
		t.Fatal(replay, err)
	}
	f.drain()
	if len(f.rows()) != 2 || f.run(receipt.ID).Status != "completed" {
		t.Fatal("expected one write from the selection")
	}
}

func TestWorkflowUsesFinalEditability(t *testing.T) {
	repo, pool, actor := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"memo":{"type":"short_text","settings":{"rules":{"editable":[{"field":"name","op":"eq","value":"Closed"}]}}}}}`)}})
	queue, err := (&Service{sessionPool: pool}).OpenJobs(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	f := &workflowFixture{t, repo, pool, actor, queue}
	f.publish("fill", `{"label":"Fill","object":"Note","scope":"object","placements":["button"],"parameters":{"title":{"kind":"text","required":true}},"start":"edit","nodes":{
 "edit":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"ref":"input.title"},"memo":{"literal":"From workflow"}}}],"next":"done"},
 "done":{"kind":"end"}}}`)
	for title, want := range map[string]string{"Closed": "failed", "Open": "completed"} {
		receipt, err := f.StartWorkflow(t.Context(), actor, "fill", "run", wf.Input{Values: map[string]any{"title": title}}, title)
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		if status := f.run(receipt.ID).Status; status != want {
			t.Fatalf("%s: got %s, want %s", title, status, want)
		}
	}
	if rows := f.rows(); len(rows) != 1 || rows[0].Values["name"] != "Open" || rows[0].Values["memo"] != "From workflow" {
		t.Fatalf("unexpected effects: %+v", rows)
	}
}
