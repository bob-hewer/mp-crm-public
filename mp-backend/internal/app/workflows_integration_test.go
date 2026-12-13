package app

import (
	"bytes"
	"encoding/json"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

// Use the same session, scoped API identity and published catalog as the
// record tests. No worker consumes jobs here, so cancellation is deterministic.
func checkWorkflowTransports(t *testing.T, web, public recordHTTPFixture, keyID string) {
	t.Helper()
	const key = "reviewTicket"
	const admin = "/api/web/admin/workflows/" + key
	type object = map[string]any
	definition := workflows.Definition{
		Label: "Review ticket", Object: "Ticket", Scope: "object",
		Placements: []string{"button", "api"},
		Trigger:    workflows.Trigger{WebhookKey: keyID},
		Parameters: workflows.Parameters{"amount": {Kind: "integer", Required: true}},
		Start:      "done", Nodes: map[string]workflows.Node{"done": {Kind: "end"}},
	}
	save := object{"revision": 0, "definition": definition}
	var draft workflows.Draft
	public.call("GET", "/api/v1/admin/workflows/"+key, nil, 404, nil)
	public.call("GET", "/api/v1/workflow-inbox", nil, 404, nil)
	web.call("POST", "/api/web/webhooks/"+key, object{}, 404, nil)
	// Verify that editing an incomplete graph preserves an explicitly
	// bound JSON null through both the HTTP codec and PostgreSQL JSONB.
	const unfinished = "/api/web/admin/workflows/unfinishedAction"
	partial := json.RawMessage(`{"revision":0,"definition":{"label":"","scope":"","object":"","start":"","nodes":{"edit":{"kind":"command","commands":[{"op":"update","object":"Ticket","values":{"name":{"literal":null}}}]}}}}`)
	web.call("PUT", unfinished, partial, 200, nil)
	var incomplete workflows.Draft
	web.call("GET", unfinished, nil, 200, &incomplete)
	if edits := incomplete.Definition.Nodes["edit"].Commands; len(edits) != 1 || string(edits[0].Values["name"].Literal) != "null" {
		t.Fatal(incomplete)
	}
	web.call("POST", unfinished+"/publish", object{"revision": incomplete.Revision, "active": true}, 400, nil)
	web.call("PUT", admin, save, 200, &draft)
	if draft.Revision != 1 || draft.Published != 0 {
		t.Fatal(draft)
	}
	web.call("PUT", admin, save, 409, nil)
	web.call("GET", admin, nil, 200, &draft)
	if draft.Definition.Trigger.WebhookKey != keyID || draft.Definition.Label != definition.Label {
		t.Fatal(draft)
	}
	web.call("POST", admin+"/publish", object{"revision": draft.Revision, "active": true}, 200, &draft)
	if draft.Published != 1 {
		t.Fatal(draft)
	}
	var document json.RawMessage
	public.call("GET", "/api/v1/openapi.json", nil, 200, &document)
	var projection struct {
		Paths map[string]struct {
			Post struct {
				Action workflows.Action `json:"x-mpcrm-action"`
			}
		}
	}
	if err := json.Unmarshal(document, &projection); err != nil {
		t.Fatal(err)
	}
	action := projection.Paths["/api/v1/actions/"+key+"/run"].Post.Action
	_, hookVisible := projection.Paths["/api/v1/webhooks/"+key]
	if action.Key != key || !action.Parameters["amount"].Required || !hookVisible || bytes.Contains(document, []byte(keyID)) {
		t.Fatal("incorrect workflow discovery in the authenticated OpenAPI document")
	}
	web.call("GET", "/api/web/workflow-inbox", nil, 200, nil)
	input := object{"values": object{"amount": 3}}
	for _, client := range []recordHTTPFixture{web, public} {
		prefix := "/api/web"
		if client.key != "" {
			prefix = "/api/v1"
		}
		var actions struct{ Items []workflows.Action }
		client.call("GET", prefix+"/actions", nil, 200, &actions)
		if len(actions.Items) != 1 || actions.Items[0].Key != key || !actions.Items[0].Parameters["amount"].Required {
			t.Fatal(prefix, actions)
		}
		path := prefix + "/actions/" + key
		if client.key == "" {
			var problem struct{ Issue workflows.Issue }
			client.call("POST", path+"/preview", object{}, 400, &problem)
			if problem.Issue.Input != "amount" {
				t.Fatal(prefix, problem)
			}
		} else {
			var problem struct {
				Error struct{ Issue workflows.Issue }
			}
			client.call("POST", path+"/preview", object{}, 400, &problem)
			if problem.Error.Issue.Input != "amount" {
				t.Fatal(prefix, problem)
			}
		}
		var preview workflows.Receipt
		client.call("POST", path+"/preview", input, 200, &preview)
		if preview.ID != "" || preview.Version != draft.Published {
			t.Fatal(prefix, preview)
		}
		client.call("POST", path+"/run", input, 400, nil)
		start := client
		start.idempotencyKey = "review-1"
		var launched, replay workflows.Receipt
		start.call("POST", path+"/run", input, 202, &launched)
		start.call("POST", path+"/run", input, 202, &replay)
		if !records.ValidID(launched.ID) || replay != launched || launched.Version != draft.Published {
			t.Fatal(prefix, launched, replay)
		}
		start.call("POST", path+"/run", object{"values": object{"amount": 4}}, 409, nil)
		run := prefix + "/workflow-runs/" + launched.ID
		var state workflows.Run
		client.call("GET", run, nil, 200, &state)
		if state.Process != key || state.Status != "pending" || state.ID != launched.ID {
			t.Fatal(state)
		}
		if client.key != "" {
			client.call("POST", run+"/answer", object{}, 404, nil)
		}
		client.call("POST", run+"/cancel", nil, 204, nil)
		client.call("GET", run, nil, 200, &state)
		if state.Status != "cancelled" {
			t.Fatal(state)
		}
	}
	var hook, replayed workflows.Receipt
	public.idempotencyKey = "delivery-1"
	public.call("POST", "/api/v1/webhooks/"+key, input, 202, &hook)
	public.call("POST", "/api/v1/webhooks/"+key, input, 202, &replayed)
	if !records.ValidID(hook.ID) || replayed != hook {
		t.Fatal(hook, replayed)
	}
	web.call("POST", admin+"/publish", object{"revision": draft.Revision, "active": false}, 200, &draft)
	if draft.Published != 0 {
		t.Fatal(draft)
	}
}
