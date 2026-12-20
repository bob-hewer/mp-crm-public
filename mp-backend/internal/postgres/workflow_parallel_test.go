package postgres

import (
	"fmt"
	"testing"

	wf "mpcrm/internal/core/workflows"
)

func TestWorkflowParallelWaitsOnlyForJoin(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	for _, join := range []bool{false, true} {
		key := "branches"
		next, tail := "", ""
		if join {
			key = "joined"
			next = `"next":"after",`
			tail = `,"after":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"literal":"Once"}}}],"next":"done"},"done":{"kind":"end"}`
		}
		live := f.publish(key, fmt.Sprintf(`{"label":"Parallel","object":"Note","scope":"object","placements":["button"],"start":"split","nodes":{
   "split":{"kind":"parallel",%s"branches":[
    {"start":"a","nodes":{"a":{"kind":"approval","assignee":{"ref":"context.actor"}}}},
    {"start":"b","nodes":{"b":{"kind":"approval","assignee":{"ref":"context.actor"}}}}
   ]}%s}}`, next, tail))
		paused, err := f.PublishWorkflow(ctx, f.admin, key, live.Revision, false)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = f.ResumeWorkflow(ctx, f.admin, key, paused.Revision, live.Published); err != nil {
			t.Fatal(err)
		}
		r, err := f.StartWorkflow(ctx, f.admin, key, "run", wf.Input{}, key)
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		inbox, err := f.WorkflowInbox(ctx, f.admin)
		if err != nil || len(inbox) != 2 || inbox[0].ID == inbox[1].ID || inbox[0].Node == inbox[1].Node {
			t.Fatal(inbox, err)
		}
		for i, s := range inbox {
			if f.run(r.ID).Status != "waiting" || len(f.rows()) != 0 {
				t.Fatal("advanced before all answers", i)
			}
			answer := wf.Answer{Node: s.Node, Values: map[string]any{"approved": true}}
			if err = f.RespondWorkflow(ctx, f.admin, s.ID, "answer", answer); err != nil {
				t.Fatal(err)
			}
			if err = f.RespondWorkflow(ctx, f.admin, s.ID, "answer", answer); err == nil {
				t.Fatal("accepted duplicate answer")
			}
			f.drain()
		}
		if f.run(r.ID).Status != "completed" {
			t.Fatal(f.run(r.ID))
		}
		if rows := f.rows(); join && len(rows) != 1 || !join && len(rows) != 0 {
			t.Fatal(rows)
		}
	}
}

func TestWorkflowInboxPaginatesParallelAssignmentsAcrossRestartAndAnswer(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("review", `{"label":"Review","object":"Note","scope":"object","placements":["button"],"start":"split","nodes":{
		"split":{"kind":"parallel","branches":[
			{"start":"a","nodes":{"a":{"label":"Confirm","kind":"approval","assignee":{"ref":"context.actor"}}}},
			{"start":"b","nodes":{"b":{"label":"Details","kind":"form","assignee":{"ref":"context.actor"},"form":{"message":{"kind":"text"}}}}},
			{"start":"timer","nodes":{"timer":{"kind":"wait","seconds":3600}}}
		]}}}`)
	root, err := f.StartWorkflow(ctx, f.admin, "review", "run", wf.Input{}, "start")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	f.publish("review", `{"label":"New version","object":"Note","scope":"object","start":"end","nodes":{"end":{"kind":"end"}}}`)
	f.RecordRepository = (&Service{sessionPool: f.pool}).Records(f.snapshot)
	page := func(cursor string) wf.Page[wf.Run] {
		t.Helper()
		result, err := f.WorkflowAssignments(ctx, f.admin, wf.InboxQuery{Limit: 1, Cursor: cursor})
		if err != nil || len(result.Items) != 1 || result.Items[0].Parent != root.ID || result.Items[0].RecordID != "" || result.Items[0].ProcessLabel != "Review" {
			t.Fatal(result, err)
		}
		return result
	}
	first := page("")
	if first.NextCursor == "" || page("").Items[0].ID != first.Items[0].ID {
		t.Fatal("missing continuation or unstable delivery", first)
	}
	monitor := func(cursor string, id string) string {
		t.Helper()
		result, err := f.WorkflowMonitor(ctx, f.admin, cursor, 1)
		if err != nil || len(result.Items) != 1 || result.Items[0].ID != id || result.Items[0].ProcessLabel != "Review" {
			t.Fatal("expected the original published assignment", result, err)
		}
		return result.NextCursor
	}
	pending := first.Items[0]
	cursor := monitor("", pending.ID)
	if cursor == "" || cursor != first.NextCursor {
		t.Fatal("inbox and monitor must continue after the same assignment", cursor, first.NextCursor)
	}
	values := map[string]any{"message": "Details"}
	if pending.Approval {
		values = map[string]any{"approved": true}
	}
	if err := f.RespondWorkflow(ctx, f.admin, pending.ID, "answer", wf.Answer{Node: pending.Node, Values: values}); err != nil {
		t.Fatal(err)
	}
	second := page(first.NextCursor)
	if other := second.Items[0]; other.ID == pending.ID || other.NodeLabel == pending.NodeLabel || second.NextCursor != "" || page("").Items[0].ID != other.ID {
		t.Fatal("answer hid or duplicated the other branch", second)
	}
	if monitor(cursor, second.Items[0].ID) != "" || monitor("", second.Items[0].ID) != "" {
		t.Fatal("the monitor listed a timer or a waiting parent")
	}
	if err := f.RespondWorkflow(ctx, f.admin, root.ID, "cancel", wf.Answer{}); err != nil {
		t.Fatal(err)
	}
	if result, err := f.WorkflowMonitor(ctx, f.admin, "", 1); err != nil || len(result.Items) != 0 {
		t.Fatal("cancelled assignments still visible", result, err)
	}
}
