package postgres

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"mpcrm/internal/core/diagnostics"
	"mpcrm/internal/core/records"
	wf "mpcrm/internal/core/workflows"
)

func TestWorkflowPublishedInputsRemainPinned(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	live := f.publish("child", noteChild)
	live.Definition.Parameters = wf.Parameters{"different": {Kind: "integer"}}
	live.Definition.Label = "Unfinished"
	if _, err := f.SaveWorkflow(ctx, f.admin, "child", live); err != nil {
		t.Fatal(err)
	}
	d, err := f.WorkflowDraft(ctx, f.admin, "child")
	if err != nil || d.PublishedInputs == nil || d.PublishedInputs.Label != "Line" || d.PublishedInputs.Scope != "object" ||
		d.PublishedInputs.Parameters["label"].Kind != "text" || d.Definition.Parameters["different"].Kind != "integer" {
		t.Fatal(d.PublishedInputs, d.Definition.Label, err)
	}
}

func TestWorkflowResumeKeepsDraftAndPinnedChildren(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("line", noteChild)
	live := f.publish("order", `{"label":"Published","object":"Note","scope":"object","placements":["button"],"start":"each",
	"nodes":{"each":{"kind":"foreach","items":{"literal":["Original"]},"limit":2,"next":"done",
	"body":{"start":"add","nodes":{"add":{"kind":"call","process":"line","with":{"label":{"ref":"loop.item"}}}}}},
	"done":{"kind":"end"}}}`)
	off, err := f.PublishWorkflow(ctx, f.admin, "order", live.Revision, false)
	if err != nil || off.PreviousVersion != live.Published || off.Published != 0 {
		t.Fatal("missing last version", off, err)
	}
	// Neither the unfinished draft nor the incompatible new child is part of the old publication.
	off.Definition.Label, off.Definition.Start = "Unfinished", "missing"
	draft, err := f.SaveWorkflow(ctx, f.admin, "order", off)
	if err != nil || draft.PreviousVersion != live.Published {
		t.Fatal(draft, err)
	}
	f.publish("line", `{"label":"New","object":"Note","scope":"object","start":"end","nodes":{"end":{"kind":"end"}}}`)
	list, err := f.WorkflowDrafts(ctx, f.admin, "line", 1)
	if err != nil || len(list.Items) != 1 || list.Items[0].PreviousVersion != live.Published || list.Items[0].Label != "Unfinished" {
		t.Fatal(list, err)
	}
	for _, invalid := range [][2]int64{{off.Revision, live.Published}, {draft.Revision, live.Published + 1}} {
		if _, err := f.ResumeWorkflow(ctx, f.admin, "order", invalid[0], invalid[1]); !errors.Is(err, records.ErrConflict) {
			t.Fatal("resumed stale revision or version", invalid, err)
		}
	}
	resumed, err := f.ResumeWorkflow(ctx, f.admin, "order", draft.Revision, draft.PreviousVersion)
	if err != nil || resumed.Published != draft.Revision || resumed.Revision != draft.Revision+1 || resumed.PreviousVersion != 0 ||
		resumed.Definition.Start != "missing" {
		t.Fatal(resumed, err)
	}
	if _, err := f.ResumeWorkflow(ctx, f.admin, "order", resumed.Revision, live.Published); !errors.Is(err, records.ErrConflict) {
		t.Fatal("resumed an active workflow", err)
	}
	if _, err := f.StartWorkflow(ctx, f.admin, "order", "run", wf.Input{}, "after-resume"); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if rows := f.rows(); len(rows) != 1 || rows[0].Values["name"] != "Original" {
		t.Fatal("lost pinned child", rows)
	}
	got, err := f.WorkflowDraft(ctx, f.admin, "order")
	if err != nil || got.Revision != resumed.Revision || got.Definition.Label != "Unfinished" || got.Definition.Start != "missing" {
		t.Fatal("draft overwritten", got, err)
	}
	got.Definition.Start = "each"
	saved, err := f.SaveWorkflow(ctx, f.admin, "order", got)
	if err != nil || saved.Revision != got.Revision+1 {
		t.Fatal("draft not editable", saved, err)
	}
}

func TestWorkflowInlineLoopWaitsAndReturnsPinnedResult(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("echo", `{"label":"Echo","object":"Note","scope":"object","parameters":{"name":{"kind":"text","required":true}},"start":"done","nodes":{
	"done":{"kind":"end","result":{"ref":"input.name"}}}}`)
	draft := f.publish("lines", `{"label":"Lines","object":"Note","scope":"object","placements":["button"],"triggerPosition":{"x":-5,"y":0},
	"parameters":{"lines":{"kind":"text[]","required":true}},"start":"title","nodes":{
	"title":{"kind":"call","process":"echo","with":{"name":{"literal":"Saved"}},"next":"batch"},
	"batch":{"kind":"foreach","label":"Line items","position":{"x":20,"y":35.5},"items":{"ref":"input.lines"},"limit":2,"next":"done",
	"body":{"start":"name","nodes":{
	  "name":{"kind":"call","process":"echo","with":{"name":{"ref":"loop.item"}},"next":"add"},
	  "add":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"ref":"name.result"},"qty":{"ref":"loop.index"}}}],"next":"review"},
	  "review":{"kind":"approval","assignee":{"ref":"context.actor"},"task":{"title":"Confirm"}}
	}}},
	"done":{"kind":"end","result":{"ref":"title.result"}}}}`)
	reloaded, err := f.WorkflowDraft(ctx, f.admin, "lines")
	if err != nil {
		t.Fatal(err)
	}
	n := reloaded.Definition.Nodes["batch"]
	if draft.Published != 1 || n.Body == nil || n.Body.Start != "name" || len(n.Body.Nodes) != 3 || n.Label != "Line items" || n.Position == nil || n.Position.Y != 35.5 || reloaded.Definition.TriggerPosition == nil || reloaded.Definition.TriggerPosition.X != -5 {
		t.Fatal("publication changed editor data", reloaded)
	}
	// Both calls must keep the original version after the child is edited.
	f.publish("echo", `{"label":"Changed","object":"Note","scope":"object","start":"done","nodes":{"done":{"kind":"end"}}}`)
	start := func(lines []any) string {
		t.Helper()
		receipt, err := f.StartWorkflow(ctx, f.admin, "lines", "run", wf.Input{Values: map[string]any{"lines": lines}}, fmt.Sprint("lines-", len(lines)))
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		return receipt.ID
	}
	if run := f.run(start([]any{})); run.Status != "completed" || run.Result != "Saved" {
		t.Fatal("empty loop", run)
	}
	if run := f.run(start([]any{"One", "Two", "Three"})); run.Status != "failed" || len(f.rows()) != 0 {
		t.Fatal("over limit", run)
	}
	id := start([]any{"One", "Two"})
	for i := range 2 {
		inbox, err := f.WorkflowInbox(ctx, f.admin)
		if err != nil || len(inbox) != 1 || inbox[0].Process != "lines" || inbox[0].Version != 1 || inbox[0].Parent != id || inbox[0].Node != "review" || !inbox[0].Approval || inbox[0].Task.Title != "Confirm" {
			t.Fatal("inline inbox", inbox, err)
		}
		if run := f.run(id); run.Status != "waiting" || run.Result != nil {
			t.Fatal("parent did not wait", run)
		}
		// Resume after a restart. Both unconnected approval ports return.
		f.RecordRepository = (&Service{sessionPool: f.pool}).Records(f.snapshot)
		answer := wf.Answer{Node: "review", Values: map[string]any{"approved": i == 0}}
		if err := f.RespondWorkflow(ctx, f.admin, inbox[0].ID, "answer", answer); err != nil {
			t.Fatal(err)
		}
		f.drain()
	}
	run := f.run(id)
	if run.Status != "completed" || run.Result != "Saved" {
		t.Fatal("result", run)
	}
	rows := f.rows()
	if len(rows) != 2 {
		t.Fatal("wrong number of iterations", rows)
	}
	expected := map[string]string{"One": "0", "Two": "1"}
	for _, row := range rows {
		key, _ := row.Values["name"].(string)
		if expected[key] != fmt.Sprint(row.Values["qty"]) {
			t.Fatal("item or index", row)
		}
		delete(expected, key)
	}
}

func TestWorkflowContextCallsAndInlineForm(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	record := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Example"})
	f.publish("lookup", `{"label":"Lookup","object":"Note","scope":"record","start":"read","nodes":{
	"read":{"kind":"read","object":"Note","id":{"ref":"context.id"},"fields":["name"],"next":"done"},
	"done":{"kind":"end","result":{"ref":"read.name"}}}}`)
	f.publish("single", `{"label":"Single","object":"Note","scope":"record","placements":["button"],"start":"sub","nodes":{
	"sub":{"kind":"call","mode":"context","process":"lookup","next":"done"},
	"done":{"kind":"end","result":{"ref":"sub.result"}}}}`)
	single, err := f.StartWorkflow(ctx, f.admin, "single", "run", wf.Input{ID: record.ID}, "record")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	if run := f.run(single.ID); run.Status != "completed" || run.Result != "Example" {
		t.Fatal(run)
	}
	f.publish("ask", `{"label":"Ask","object":"Note","scope":"selection","parameters":{"title":{"kind":"text","required":true}},"start":"each","nodes":{
	"each":{"kind":"foreach","items":{"ref":"context.ids"},"limit":5,"next":"done","body":{"start":"form","nodes":{
	  "form":{"kind":"form","delivery":"inline","form":{"link":{"kind":"uuid","target":"Note","required":true}}}
	}}},
	"done":{"kind":"end","result":{"ref":"input.title"}}}}`)
	f.publish("many", `{"label":"Many","object":"Note","scope":"selection","parameters":{"title":{"kind":"text","required":true}},"placements":["button"],"start":"sub","nodes":{
	"sub":{"kind":"call","mode":"context","process":"ask","next":"done"},
	"done":{"kind":"end","result":{"ref":"sub.result"}}}}`)
	actions, err := f.WorkflowActions(ctx, f.admin)
	if err != nil || len(actions) != 2 || !actions[0].Inline || actions[1].Inline {
		t.Fatal("inline discovery", actions, err)
	}
	selection, err := f.StartWorkflow(ctx, f.admin, "many", "run", wf.Input{IDs: []string{record.ID}, Values: map[string]any{"title": "Selected"}}, "selection")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	inbox, err := f.WorkflowInbox(ctx, f.admin)
	if err != nil || len(inbox) != 1 || inbox[0].Root != selection.ID || inbox[0].Delivery != "inline" || inbox[0].Form["link"].Target != "Note" {
		t.Fatal(inbox, err)
	}
	id := inbox[0].ID
	if run := f.run(id); run.Root != selection.ID || run.Delivery != "inline" {
		t.Fatal(run)
	}
	answer := wf.Answer{Node: "form", Values: map[string]any{"link": records.NewID()}}
	if err := f.RespondWorkflow(ctx, f.admin, id, "answer", answer); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("accepted missing record", err)
	}
	answer.Values["link"] = record.ID
	if err := f.RespondWorkflow(ctx, f.admin, id, "answer", answer); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if run := f.run(selection.ID); run.Status != "completed" || run.Result != "Selected" {
		t.Fatal(run)
	}
}

func TestWorkflowApprovalFieldsAndAllowedDecision(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("review", `{"label":"Review","object":"Note","scope":"object","placements":["button"],"start":"ask","nodes":{
	"ask":{"kind":"approval","assignee":{"ref":"context.actor"},"task":{"decision":"approve"},
	"form":{"rows":{"kind":"json[]","required":true,"columns":{"choice":{"kind":"text","options":["A","B"],"required":true},"price":{"kind":"integer","required":true}}}},
	"next":"each"},
	"each":{"kind":"foreach","items":{"ref":"ask.rows"},"limit":10,"next":"done","body":{"start":"add","nodes":{
	  "add":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"ref":"loop.item.choice"},"qty":{"ref":"loop.item.price"}}}]}
	}}},
	"done":{"kind":"end","result":{"ref":"ask.comment"}}}}`)
	job, err := f.StartWorkflow(ctx, f.admin, "review", "run", wf.Input{}, "review")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	review := f.run(job.ID)
	if !review.Approval || review.Task.Decision != "approve" || review.Form["comment"].Kind != "text" || len(review.Form["rows"].Columns) != 2 {
		t.Fatal(review)
	}
	answer := func(accept bool, comment, choice string) error {
		return f.RespondWorkflow(ctx, f.admin, job.ID, "answer", wf.Answer{Node: "ask", Values: map[string]any{
			"approved": accept, "comment": comment, "rows": []any{map[string]any{"choice": choice, "price": 4}},
		}})
	}
	for _, bad := range []error{answer(false, "OK", "A"), answer(true, strings.Repeat("x", 4001), "B"), answer(true, "OK", "C")} {
		if !errors.Is(bad, records.ErrInvalid) {
			t.Fatal("approval validation", bad)
		}
	}
	issues := diagnostics.Collect[*wf.Issue](answer(true, strings.Repeat("я", 4001), "C"))
	if len(issues) != 2 || issues[0].Input != "comment" || issues[0].Code != "max_length" ||
		issues[1].Input != "rows" || issues[1].Column != "choice" {
		t.Fatal("expected comment and table errors", issues)
	}
	if err := answer(true, "OK", "B"); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if run := f.run(job.ID); run.Status != "completed" || run.Result != "OK" {
		t.Fatal(run)
	}
	rows := f.rows()
	if len(rows) != 1 || rows[0].Values["name"] != "B" || rows[0].Values["qty"] != int64(4) {
		t.Fatal(rows)
	}
}
