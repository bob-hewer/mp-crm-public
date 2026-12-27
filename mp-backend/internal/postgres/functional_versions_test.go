package postgres

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/internal/core/integrations"
	wf "mpcrm/internal/core/workflows"
)

func TestFunctionalWorkflowVersion(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	d := wf.Draft{Definition: wf.Definition{Label: "Name", Object: "Note", Scope: "object", Start: "done", Nodes: map[string]wf.Node{"done": {Kind: "end"}}}}
	save := func(want int64) {
		var err error
		d, err = f.SaveWorkflow(ctx, f.admin, "example", d)
		if err != nil || d.WorkingVersion != want {
			t.Fatal(d, err)
		}
	}
	save(1)
	save(1)
	d, err := f.PublishWorkflow(ctx, f.admin, "example", d.Revision, true)
	if err != nil || d.ActiveVersion != 1 {
		t.Fatal(d, err)
	}
	d.Definition.TriggerPosition = &wf.Position{X: 5}
	save(1)
	d, err = f.PublishWorkflow(ctx, f.admin, "example", d.Revision, false)
	if err != nil || d.ActiveVersion != 0 {
		t.Fatal(d, err)
	}
	d.Definition.Start = "unfinished"
	save(2)
	save(2)
	d, err = f.ResumeWorkflow(ctx, f.admin, "example", d.Revision, d.PreviousVersion)
	if err != nil || d.ActiveVersion != 1 || d.WorkingVersion != 2 {
		t.Fatal(d, err)
	}
}

func TestFunctionalOutgoingVersion(t *testing.T) {
	f := workflowDB(t)
	h := outgoingServer(t, f, func(context.Context, string, wf.HTTPPayload) (wf.HTTPResponse, error) { panic("draft delivered") })
	var saved integrations.OutgoingRule
	check := func(method, path, body string, working, active int64) {
		t.Helper()
		_, raw, err := h.execute(t, method, path, body, "")
		saved = integrations.OutgoingRule{}
		if err != nil || json.Unmarshal([]byte(raw), &saved) != nil || saved.WorkingVersion != working || saved.ActiveVersion != active || strings.Contains(raw, "private-path") {
			t.Fatal(raw, err)
		}
	}
	check("POST", outgoingPath, outgoingInput, 1, 1)
	path := outgoingPath + "/" + saved.ID
	check("PATCH", path, `{"revision":1,"active":false}`, 1, 0)
	const incomplete = `"active":false,"draft":true,"label":"Unfinished","object":"Note","scope":"record","trigger":{},"http":{"method":"POST"}}`
	check("PUT", path, `{"revision":2,`+incomplete, 2, 0)
	check("PUT", path, `{"revision":3,`+incomplete, 2, 0)
	check("PATCH", path, `{"revision":4,"active":true}`, 2, 1)
	check("GET", path, "", 2, 1)
	if saved.Label != "Unfinished" || !saved.Active {
		t.Fatal(saved)
	}
	check("PATCH", path, `{"revision":5,"active":false}`, 2, 0)
	check("PUT", path, `{"revision":6,`+outgoingInput[1:], 2, 2)
	// Legacy clients submit a full validated replacement in the disabled state.
	disabled := strings.Replace(strings.Replace(outgoingInput, "true", "false", 1), "/private-path", "/new-target", 1)
	check("PUT", path, `{"revision":7,`+disabled[1:], 3, 0)
	check("PATCH", path, `{"revision":8,"active":true}`, 3, 3)
}

func TestFunctionalVersionsUpgrade(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	live := f.publish("example", `{"label":"Automation","object":"Note","scope":"object","start":"done","nodes":{"done":{"kind":"end"}}}`)
	live.Definition.TriggerPosition = &wf.Position{X: 44}
	if _, err := f.SaveWorkflow(ctx, f.admin, "example", live); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pool.Exec(ctx, "ALTER TABLE "+workflowDrafts+" DROP COLUMN working_version; ALTER TABLE "+workflowVersions+" DROP COLUMN functional_version"); err != nil {
		t.Fatal(err)
	}
	db := &Service{sessionPool: f.pool}
	if err := db.PublishCatalog(ctx, f.snapshot(), false); err != nil {
		t.Fatal(err)
	}
	got, err := f.WorkflowDraft(ctx, f.admin, "example")
	if err != nil || got.WorkingVersion != 1 || got.ActiveVersion != 1 {
		t.Fatal(got, err)
	}
}
