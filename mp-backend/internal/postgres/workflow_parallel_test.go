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
