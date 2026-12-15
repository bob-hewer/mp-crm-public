package postgres

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/core/workflows"
)

func TestRestoredApprovalAndLoop(t *testing.T) {
	ctx := t.Context()
	const id = "11111111-1234-4123-a123-123456789027"
	const pin = "11111111-1234-4123-a123-123456789029"
	spec := strings.Replace(pipelineDeal, `"owner":{"type":"relation"}`, `"owner":{"type":"relation"},"related":{"type":"relation_many"}`, 1)
	spec = strings.Replace(spec, `"owner":{"targets":["User"]}`, `"owner":{"targets":["User"]},"related":{"targets":["Deal"]}`, 1)
	spec = strings.Replace(spec, `"from":"new","to":"work"`, `"from":"new","to":"work","hooks":["wf1111111112344123a123123456789027"]`, 1)
	repo, pool, admin := recordFixture(t, pipelineFiles(spec))
	queue, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, repo, pool, admin, queue}
	const definition = `{
  "name":"Confirm changes","trigger":{"kind":"pipeline_transition","object_key":"Deal"},
  "graph":{"nodes":[
   {"kind":"trigger","id":"start","label":"Start"},
   {"kind":"approval","id":"check","label":"Check","config":{"title":"Confirm","assigneeId":{"$expr":"trigger.owner"},"fields":[],"approvalChoices":[{"approved":true,"label":"OK"},{"approved":false,"label":"Cancel"}]}},
   {"kind":"condition","id":"decision","label":"Decision","config":{"left":{"$ref":"steps.check.approved"},"operator":"equals","right":true}},
   {"kind":"foreach","id":"each","label":"Each","config":{"items":{"$expr":"trigger.related"}},"body":{
     "nodes":[
      {"kind":"trigger","id":"item","label":"Item"},
      {"kind":"read","id":"fetch","label":"Fetch","config":{"objectKey":"Deal","recordId":{"$expr":"item"}}},
      {"kind":"update","id":"change","label":"Change","config":{"objectKey":"Deal","recordId":{"$expr":"steps.fetch.id"},"values":{"name":{"$expr":"steps.fetch.values.name + ' updated'"}}}}],
     "edges":[{"source":"item","target":"fetch"},{"source":"fetch","target":"change"}]}},
   {"kind":"update","id":"decline","label":"Decline","config":{"objectKey":"Deal","recordId":{"$ref":"input.recordId"},"values":{"reason":"cancelled"}}}],
   "edges":[{"source":"start","target":"check"},{"source":"check","target":"decision"},{"source":"decision","target":"each","port":"true"},{"source":"decision","target":"decline","port":"false"}]}}`
	digest := sha256.Sum256([]byte(definition))
	raw, err := json.Marshal(map[string]any{
		`mp_workflow/["` + id + `"]`:          map[string]any{"id": id, "name": "Confirm changes", "draft_json": definition, "active": true, "published_version_id": pin},
		`mp_workflow_version/["` + pin + `"]`: map[string]any{"id": pin, "workflow_id": id, "created_at": "2026-03-04T10:00:00Z", "definition_json": definition, "checksum": hex.EncodeToString(digest[:])},
	})
	if err != nil {
		t.Fatal(err)
	}
	sections := map[string][]byte{"workflows": raw}
	plans, err := transfer.ConvertWorkflows(sections)
	if err != nil || len(plans) != 2 {
		t.Fatal("conversion", err, len(plans))
	}
	pinned := map[string]workflows.Definition{}
	for _, plan := range plans {
		for _, version := range plan.Versions {
			if err := version.Validate(repo.snapshot(), pinned); err != nil {
				t.Fatal(plan.Key, err)
			}
			pinned[plan.Key] = version
		}
	}
	if err := repo.runMutation(ctx, admin, "", func(tx *recordTx) error { return tx.restoreWorkflows(sections) }); err != nil {
		t.Fatal(err)
	}
	for i, approved := range []bool{false, true} {
		related, err := repo.Create(ctx, admin, "Deal", records.Change{Values: map[string]any{"name": "link"}})
		if err != nil {
			t.Fatal(err)
		}
		row, err := repo.Create(ctx, admin, "Deal", records.Change{Values: map[string]any{"name": "ask", "amount": i + 1, "related": []any{map[string]any{"id": related.ID}}}})
		if err != nil {
			t.Fatal(err)
		}
		item, err := repo.Transition(ctx, admin, records.Ref{Object: "Deal", ID: row.ID}, pipelines.Command{ModelRevision: repo.snapshot().Digest(), Version: row.Version, To: "work"}, false)
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		inbox, err := repo.WorkflowInbox(ctx, admin)
		if err != nil || len(inbox) != 1 || inbox[0].Node != "check" {
			t.Fatal(inbox, err)
		}
		run := inbox[0].ID
		if err := repo.RespondWorkflow(ctx, admin, run, "answer", workflows.Answer{Node: "check", Values: map[string]any{"approved": approved}}); err != nil {
			t.Fatal(err)
		}
		f.drain()
		if got := f.run(run); got.Status != "completed" {
			t.Fatal(got)
		}
		link, err := repo.Get(ctx, admin, "Deal", related.ID)
		if err != nil || approved != (link.Values["name"] == "link updated") {
			t.Fatal(link, err)
		}
		parent, err := repo.Get(ctx, admin, "Deal", item.ID)
		if err != nil || approved == (parent.Values["reason"] == "cancelled") {
			t.Fatal(parent, err)
		}
		if err := repo.Delete(ctx, admin, "Deal", parent.ID, parent.Version); err != nil {
			t.Fatal(err)
		}
	}
}
