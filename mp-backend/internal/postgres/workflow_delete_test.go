package postgres

import (
	"errors"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestDeleteWorkflowPreservesRunsAndBlocksReferences(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	d := f.publish("child", `{"label":"Child","scope":"object","object":"Note","placements":["button"],"start":"done","nodes":{"done":{"kind":"end"}}}`)
	job, err := f.StartWorkflow(ctx, f.admin, "child", "run", workflows.Input{}, "beforeDelete")
	if err != nil {
		t.Fatal(err)
	}
	erase := func(actor iam.Principal, revision, published int64, want error) {
		t.Helper()
		if err := f.DeleteWorkflow(ctx, actor, "child", revision, published); !errors.Is(err, want) {
			t.Fatalf("delete: got %v, want %v", err, want)
		}
	}
	erase(iam.Principal{SubjectID: records.NewID()}, d.Revision, d.Published, records.ErrForbidden)
	erase(f.admin, d.Revision+1, d.Published, records.ErrConflict)
	erase(f.admin, d.Revision, 0, records.ErrConflict)
	parent := f.publish("parent", `{"label":"Uses child","scope":"object","object":"Note","placements":["button"],"start":"batch","nodes":{
	"batch":{"kind":"foreach","items":{"literal":["row"]},"limit":2,"body":{"start":"call","nodes":{"call":{"kind":"call","process":"child"}}},"next":"end"},
	"end":{"kind":"end"}}}`)
	caller, err := f.StartWorkflow(ctx, f.admin, "parent", "run", workflows.Input{}, "oldParent")
	if err != nil {
		t.Fatal(err)
	}
	erase(f.admin, d.Revision, d.Published, records.ErrInUse)
	parent, err = f.PublishWorkflow(ctx, f.admin, "parent", parent.Revision, false)
	if err != nil {
		t.Fatal(err)
	}
	erase(f.admin, d.Revision, d.Published, records.ErrInUse)
	batch := parent.Definition.Nodes["batch"]
	parent.Definition.Nodes["batch"] = workflows.Node{Kind: "parallel", Next: "end", Branches: []workflows.Graph{
		*batch.Body, {Start: "done", Nodes: map[string]workflows.Node{"done": {Kind: "end"}}},
	}}
	parent, err = f.SaveWorkflow(ctx, f.admin, "parent", parent)
	if err != nil {
		t.Fatal(err)
	}
	erase(f.admin, d.Revision, d.Published, records.ErrInUse)
	parent, err = f.PublishWorkflow(ctx, f.admin, "parent", parent.Revision, true)
	if err != nil {
		t.Fatal(err)
	}
	parent.Definition.Start = "end"
	delete(parent.Definition.Nodes, "batch")
	parent, err = f.SaveWorkflow(ctx, f.admin, "parent", parent)
	if err != nil {
		t.Fatal(err)
	}
	erase(f.admin, d.Revision, d.Published, records.ErrInUse)
	if _, err := f.PublishWorkflow(ctx, f.admin, "parent", parent.Revision, true); err != nil {
		t.Fatal(err)
	}
	erase(f.admin, d.Revision, d.Published, nil)
	if _, err := f.WorkflowDraft(ctx, f.admin, "child"); !errors.Is(err, records.ErrNotFound) {
		t.Fatalf("deleted draft: %v", err)
	}
	if page, err := f.WorkflowDrafts(ctx, f.admin, "", 10); err != nil || len(page.Items) != 1 || page.Items[0].Key != "parent" {
		t.Fatal(page, err)
	}
	if _, err := f.StartWorkflow(ctx, f.admin, "child", "run", workflows.Input{}, "afterDelete"); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("new run", err)
	}
	f.drain()
	if run := f.run(job.ID); run.Status != "completed" || len(run.History) == 0 {
		t.Fatal(run)
	}
	if run := f.run(caller.ID); run.Status != "completed" {
		t.Fatal("pinned call to deleted child", run)
	}
	d.Revision = 0
	if _, err := f.SaveWorkflow(ctx, f.admin, "child", d); !errors.Is(err, records.ErrConflict) {
		t.Fatal("reused a deleted key", err)
	}
}
