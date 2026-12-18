package postgres

import (
	"encoding/json"
	"errors"
	"testing"

	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	wf "mpcrm/internal/core/workflows"
)

func TestWorkflowUpgradePrivateLoopAndRepublish(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	child := "loop1234567890abcdef1234567890abcdef"
	// The generated commands and expressions reuse step IDs from the parent.
	helper := `{"label":"Для каждого","object":"Note","scope":"object","start":"read",
 "parameters":{"item":{"kind":"uuid","required":true},"parentId":{"kind":"uuid","required":true}},
 "nodes":{"read":{"kind":"read","object":"Note","id":{"ref":"input.item"},"fields":["name"],"next":"copy"},
 "done":{"kind":"end"},"copy":{"kind":"command","next":"done","commands":[{"op":"create","object":"Note","values":{"name":{"expression":"{{ {read.name} + \" {read.name}\" }}"}}}]}}}`
	f.publish(child, helper)
	f.publish("ordinary", helper)
	parent := `{"label":"Original","object":"Note","scope":"record","start":"read","placements":["button"],"nodes":{
 "read":{"kind":"foreach","process":"` + child + `","items":{"ref":"input.batch"},"limit":5,
 "with":{"item":{"ref":"loop.item"},"parentId":{"ref":"context.id"}},"next":"done"},
 "done":{"kind":"end"}},"parameters":{"batch":{"kind":"uuid[]","required":true}}}`
	live := f.publish("parent", parent)
	off, err := f.PublishWorkflow(ctx, f.admin, "parent", live.Revision, false)
	if err != nil {
		t.Fatal(err)
	}
	var incomplete wf.Definition
	if err = json.Unmarshal([]byte(parent), &incomplete); err != nil {
		t.Fatal(err)
	}
	n := incomplete.Nodes["read"]
	n.Next = ""
	incomplete.Nodes["read"] = n
	delete(incomplete.Nodes, "done")
	before, err := f.SaveWorkflow(ctx, f.admin, "parent", wf.Draft{Revision: off.Revision, Definition: incomplete})
	if err != nil {
		t.Fatal(err)
	}
	db := &Service{sessionPool: f.pool}
	// Only the isolated fixture is downgraded to the preceding store.
	if _, err := f.pool.Exec(ctx, "ALTER TABLE "+workflowDrafts+" DROP COLUMN deleted_at"); err != nil {
		t.Fatal(err)
	}
	if err := db.VerifyCatalog(ctx, f.snapshot()); !errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("missing upgrade signal", err)
	}
	for range 2 {
		if err := db.PublishCatalog(ctx, f.snapshot(), false); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.VerifyCatalog(ctx, f.snapshot()); err != nil {
		t.Fatal(err)
	}
	if _, err = f.WorkflowDraft(ctx, f.admin, child); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("helper still listed", err)
	}
	if _, err = f.WorkflowDraft(ctx, f.admin, "ordinary"); err != nil {
		t.Fatal(err)
	}
	got, err := f.WorkflowDraft(ctx, f.admin, "parent")
	if err != nil || got.Revision != before.Revision+1 || got.Published != 0 || got.PreviousVersion != live.Published {
		t.Fatal(got, err)
	}
	loop := got.Definition.Nodes["read"]
	if loop.Body == nil || loop.Process != "" || loop.Next == "" || loop.Body.Start == "read" {
		t.Fatal(loop)
	}
	if _, err = f.PublishWorkflow(ctx, f.admin, "parent", got.Revision, true); err != nil {
		t.Fatal(err)
	}
	row := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Sample"})
	r, err := f.StartWorkflow(ctx, f.admin, "parent", "run", wf.Input{ID: row.ID, Values: map[string]any{"batch": []any{row.ID}}}, "inline")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	if run := f.run(r.ID); run.Status != "completed" {
		t.Fatal(run)
	}
	rows := f.rows()
	if len(rows) != 2 || rows[0].Values["name"] != "Sample {read.name}" && rows[1].Values["name"] != "Sample {read.name}" {
		t.Fatal(rows)
	}
}
