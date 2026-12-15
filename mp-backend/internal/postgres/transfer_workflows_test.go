package postgres

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestRestoredWorkflowButtons(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	worker := discussionMember(t, r, admin, "employee@example.com")
	accounts := r.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Notes", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Writers", "key": "writers", "users": []any{
		map[string]any{"id": worker.SubjectID}, map[string]any{"id": key.UserID},
	}})
	grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "all"}}
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: grants}); err != nil {
		t.Fatal(err)
	}
	queue, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	row := fCreate(t, r, admin, "Note", map[string]any{"name": "Before"})
	rows := map[string]any{}
	keys := map[string]string{}
	for _, spec := range []struct{ name, mode, target, surface string }{
		{"change", "button", "record", "compact"}, {"all", "button_api", "entity", "kanban"},
		{"selected", "button", "selection", "bulk"}, {"service", "api", "entity", "calendar"},
	} {
		id, pin := records.NewID(), records.NewID()
		keys[spec.name] = "wf" + strings.ReplaceAll(id, "-", "")
		last := `{"kind":"end","id":"finish","label":"Done"}`
		if spec.name == "change" {
			last = `{"kind":"update","id":"finish","label":"Change","config":{"objectKey":"Note","recordId":{"$ref":"input.recordId"},"values":{"name":"Changed"}}}`
		}
		// The current action overrides the published graph's stale button.
		definition := fmt.Sprintf(`{"name":%q,"trigger":{"kind":"action","object_key":"Note","config":{"action":{"key":"old","label":"Old","object_key":"Note","mode":"button"}}},
			"graph":{"nodes":[{"kind":"trigger","id":"start","label":"Start"},%s],"edges":[{"source":"start","target":"finish"}]}}`, spec.name, last)
		action := fmt.Sprintf(`{"key":%q,"label":%q,"object_key":"Note","mode":%q,"target":%q,"grouped":true,"color":"#3b82f6",
			"placements":[{"surface":%q,"position":-10}]}`, spec.name, spec.name, spec.mode, spec.target, spec.surface)
		digest := sha256.Sum256([]byte(definition))
		rows[`mp_workflow/["`+id+`"]`] = map[string]any{"id": id, "name": spec.name, "draft_json": definition, "active": true, "published_version_id": pin}
		rows[`mp_workflow_version/["`+pin+`"]`] = map[string]any{"id": pin, "workflow_id": id, "created_at": "2026-03-04T10:00:00Z", "definition_json": definition, "checksum": hex.EncodeToString(digest[:])}
		rows[`mp_workflow_action/["`+id+`"]`] = map[string]any{"id": id, "definition_json": action}
	}
	standalone := records.NewID()
	rows[`mp_workflow_action/["`+standalone+`"]`] = map[string]any{"id": standalone,
		"definition_json": `{"key":"change","label":"Later","object_key":"Note","mode":"button","scope":"record","color":"#dcfce7"}`}
	raw, err := json.Marshal(rows)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.runMutation(ctx, admin, "", func(tx *recordTx) error {
		return tx.restoreWorkflows(map[string][]byte{"workflows": raw})
	}); err != nil {
		t.Fatal(err)
	}
	// A separate catalogue entry may reuse the key of a published action.
	// It is editable but must not be listed among executable actions.
	standaloneKey := "action" + strings.ReplaceAll(standalone, "-", "")
	draft, err := r.WorkflowDraft(ctx, admin, standaloneKey)
	if err != nil || draft.Published != 0 || draft.Revision != 1 || draft.Definition.Button.Color != "green" ||
		draft.Definition.Button.Label != "Later" || len(draft.Definition.Nodes) != 0 {
		t.Fatal("missing standalone action draft", draft, err)
	}
	if _, err := r.StartWorkflow(ctx, worker, standaloneKey, "preview", workflows.Input{ID: row.ID}, ""); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("unbound action became available", err)
	}
	if _, err := r.WorkflowDrafts(ctx, worker, "", 10); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("employee opened the editor", err)
	}
	actions, err := r.WorkflowActions(ctx, worker)
	if err != nil || len(actions) != 3 {
		t.Fatal(actions, err)
	}
	expected := map[string]string{"change": "record", "all": "object", "selected": "selection"}
	for _, a := range actions {
		if a.Key != keys[a.Button.Label] || a.Scope != expected[a.Button.Label] || a.Button.Position != -10 || a.Button.Color != "blue" {
			t.Fatal("incorrect restored button", a)
		}
		delete(expected, a.Button.Label)
	}
	if _, err := r.StartWorkflow(ctx, worker, keys["service"], "preview", workflows.Input{}, ""); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("browser reached API-only action", err)
	}
	if _, err := r.StartWorkflow(ctx, api, keys["service"], "preview", workflows.Input{}, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := r.StartWorkflow(ctx, api, keys["change"], "preview", workflows.Input{ID: row.ID}, ""); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("integration reached button-only action", err)
	}
	for name, input := range map[string]workflows.Input{"change": {ID: row.ID}, "selected": {IDs: []string{row.ID}}, "all": {}} {
		if _, err := r.StartWorkflow(ctx, worker, keys[name], "run", input, name); err != nil {
			t.Fatal(name, err)
		}
	}
	f := workflowFixture{t, r.RecordRepository, pool, admin, queue}
	f.drain()
	if got, err := r.Get(ctx, worker, "Note", row.ID); err != nil || got.Values["name"] != "Changed" {
		t.Fatal(got, err)
	}
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: grants[:1]}); err != nil {
		t.Fatal(err)
	}
	if actions, err := r.WorkflowActions(ctx, worker); err != nil || len(actions) != 2 {
		t.Fatal("command remained available after write revocation", actions, err)
	}
	if _, err := r.StartWorkflow(ctx, worker, keys["change"], "run", workflows.Input{ID: row.ID}, "again"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("write permission was not rechecked", err)
	}
}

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
