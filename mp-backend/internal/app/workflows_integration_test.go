package app

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"mpcrm/internal/core/diagnostics"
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
		Parameters: workflows.Parameters{"amount": {Kind: "integer", Label: "Internal caption", Required: true}},
		Start:      "done", Nodes: map[string]workflows.Node{"done": {Kind: "end"}},
	}
	save := object{"revision": 0, "definition": definition}
	var draft workflows.Draft
	public.call("GET", "/api/v1/admin/workflows", nil, 404, nil)
	public.call("GET", "/api/v1/workflow-runs?process="+key, nil, 404, nil)
	public.call("GET", "/api/v1/admin/workflows/"+key, nil, 404, nil)
	public.call("GET", "/api/v1/admin/workflow-assignments", nil, 404, nil)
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
	// The template editor deliberately clears literal request data. A blank
	// binding must round-trip as a draft, never a sendable empty string.
	copy := json.RawMessage(`{"revision":1,"definition":{"label":"Dispatch copy","scope":"record","object":"Ticket",
	"trigger":{"conditions":[{"events":["update"],"beforeFilter":{"field":"name","op":"eq","value":"New"},"filter":{"field":"name","op":"eq","value":"Paid"}},{}]},
	"start":"send","nodes":{"send":{"kind":"http","next":"done","http":{"body":{"draft":{"kind":"json","source":""}}}},
	"done":{"kind":"end"}}}}`)
	web.call("PUT", unfinished, copy, 200, nil)
	var restored workflows.Draft
	web.call("GET", unfinished, nil, 200, &restored)
	conditions := restored.Definition.Trigger.Conditions
	if len(conditions) != 2 || len(conditions[0].BeforeFilter) == 0 || len(conditions[0].Filter) == 0 || len(conditions[1].Events) != 0 {
		t.Fatal("lost unfinished event conditions", conditions)
	}
	request := restored.Definition.Nodes["send"].HTTP
	if restored.Published != 0 || request == nil || request.Body.Draft == nil ||
		request.Body.Draft.Kind != "json" || request.Body.Draft.Source != "" || request.Body.Literal != nil {
		t.Fatal("lost a cleared template binding", restored)
	}
	web.call("PUT", admin, save, 200, &draft)
	if draft.Revision != 1 || draft.Published != 0 {
		t.Fatal(draft)
	}
	web.call("PUT", admin, save, 409, nil)
	web.call("GET", admin, nil, 200, &draft)
	if draft.Definition.Trigger.WebhookKey != keyID || draft.Definition.Label != definition.Label {
		t.Fatal(draft)
	}
	// Both editors opened the same inactive draft. Publishing without editing
	// leaves its revision unchanged, but invalidates the other editor's save.
	other := draft
	other.Definition.Label = "Local change"
	web.call("POST", admin+"/publish", object{"revision": draft.Revision, "active": true}, 200, &draft)
	web.call("PUT", admin, object{"revision": other.Revision, "published": other.Published, "definition": other.Definition}, 409, nil)
	web.call("GET", admin, nil, 200, &draft)
	if draft.Published != 1 || draft.Revision != 1 || draft.Definition.Label != definition.Label {
		t.Fatal(draft)
	}
	const catalog = "/api/web/admin/workflows"
	const runs = "/api/web/workflow-runs?process=" + key
	web.call("GET", catalog+"?limit=0", nil, 400, nil)
	web.call("GET", catalog+"?cursor=a&cursor=b", nil, 400, nil)
	web.call("GET", "/api/web/workflow-runs?process=", nil, 400, nil)
	web.call("GET", runs+"&cursor=notAnId", nil, 400, nil)
	web.call("GET", runs+"&actor=all", nil, 400, nil)
	var drafts struct {
		Items []struct {
			Key, Label, Object  string
			Revision, Published int
		}
		NextCursor string
	}
	web.call("GET", catalog+"?limit=1", nil, 200, &drafts)
	if len(drafts.Items) != 1 || drafts.Items[0].Key != key || drafts.Items[0].Label != definition.Label ||
		drafts.Items[0].Object != definition.Object || drafts.Items[0].Published != 1 || drafts.NextCursor != key {
		t.Fatal(drafts)
	}
	web.call("GET", catalog+"?cursor="+key, nil, 200, &drafts)
	if len(drafts.Items) != 1 || drafts.Items[0].Key != "unfinishedAction" || drafts.Items[0].Published != 0 {
		t.Fatal(drafts)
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
	var assignments workflows.Page[workflows.Run]
	web.call("GET", "/api/web/workflow-inbox?limit=1", nil, 200, &assignments)
	if assignments.Items == nil || len(assignments.Items) != 0 || assignments.NextCursor != "" {
		t.Fatal("expected an empty assignment page", assignments)
	}
	web.call("GET", "/api/web/workflow-inbox?id="+records.NewID(), nil, 200, nil)
	web.call("GET", "/api/web/admin/workflow-assignments?id="+records.NewID(), nil, 400, nil)
	for _, query := range []string{"limit=0", "limit=201", "id=unknown", "cursor=invalid", "id=" + records.NewID() + "&cursor=x", "limit=1&limit=2", "assignee=all"} {
		web.call("GET", "/api/web/workflow-inbox?"+query, nil, 400, nil)
		web.call("GET", "/api/web/admin/workflow-assignments?"+query, nil, 400, nil)
	}
	input := object{"values": object{"amount": 3}}
	var browserID, integrationID string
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
			var problem struct {
				Issue      workflows.Issue
				Diagnostic json.RawMessage
			}
			client.call("POST", path+"/preview", object{}, 400, &problem)
			if !bytes.Contains(problem.Diagnostic, []byte("Internal caption")) {
				t.Fatal("browser lost input caption", string(problem.Diagnostic))
			}
			if problem.Issue.Input != "amount" {
				t.Fatal(prefix, problem)
			}
		} else {
			var problem struct {
				Error struct {
					Issue      workflows.Issue
					Diagnostic json.RawMessage
				}
			}
			client.call("POST", path+"/preview", object{}, 400, &problem)
			if bytes.Contains(problem.Error.Diagnostic, []byte("Internal caption")) {
				t.Fatal("integration received internal caption")
			}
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
			integrationID = launched.ID
			client.call("POST", run+"/answer", object{}, 404, nil)
		} else {
			browserID = launched.ID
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
	// This browser session belongs to the administrator. Both direct action
	// runs and the webhook delivery must appear in reverse creation order.
	checkHistory := func(path string) {
		t.Helper()
		var history struct {
			Items      []struct{ ID, Status, Node, CreatedAt string }
			NextCursor string
		}
		web.call("GET", path, nil, 200, &history)
		want := []struct{ id, status string }{{hook.ID, "pending"}, {integrationID, "cancelled"}, {browserID, "cancelled"}}
		if len(history.Items) != len(want) || history.NextCursor != "" {
			t.Fatal(path, history)
		}
		for i, item := range history.Items {
			if item.ID != want[i].id || item.Status != want[i].status || item.Node != "done" || item.CreatedAt == "" {
				t.Fatal(path, i, item)
			}
		}
	}
	checkHistory("/api/web/workflow-runs")
	start := web
	start.idempotencyKey = "review-2"
	var second workflows.Receipt
	start.call("POST", "/api/web/actions/"+key+"/run", input, 202, &second)
	var history struct {
		Items      []struct{ ID string }
		NextCursor string
	}
	web.call("GET", runs+"&limit=1", nil, 200, &history)
	if len(history.Items) != 1 || history.Items[0].ID != second.ID || history.NextCursor != second.ID {
		t.Fatal(history)
	}
	checkHistory(runs + "&cursor=" + history.NextCursor)
	// An editor with draft-only access can leave the old publication active.
	// A later publication by another editor must survive stale withdrawals.
	// A no-op save retains the functional version. Publish a distinct edit.
	definition.Label = "Review ticket again"
	web.call("PUT", admin, object{"revision": 1, "definition": definition}, 200, &draft)
	if draft.Revision != 2 || draft.Published != 1 {
		t.Fatal(draft)
	}
	web.call("POST", admin+"/publish", object{"revision": 2, "published": 1, "active": true}, 200, &draft)
	for _, active := range []bool{false, true} {
		web.call("POST", admin+"/publish", object{"revision": 2, "published": 1, "active": active}, 409, nil)
	}
	web.call("GET", admin, nil, 200, &draft)
	if draft.Revision != 2 || draft.Published != 2 {
		t.Fatal("stale editor withdrew a newer publication", draft)
	}
	web.call("POST", admin+"/publish", object{"revision": draft.Revision, "published": draft.Published, "active": false}, 200, &draft)
	if draft.Published != 0 || draft.PreviousVersion != 2 {
		t.Fatal(draft)
	}
	// The editor withdraws before saving. A stale action or webhook must
	// already be unable to start work, even with the original valid input.
	start.idempotencyKey = "after-edit"
	start.call("POST", "/api/web/actions/"+key+"/run", input, 404, nil)
	public.call("POST", "/api/v1/webhooks/"+key, input, 202, &replayed)
	if replayed != hook {
		t.Fatal("lost the receipt for the existing run")
	}
	public.idempotencyKey = "after-edit"
	public.call("POST", "/api/v1/actions/"+key+"/run", input, 404, nil)
	public.call("POST", "/api/v1/webhooks/"+key, input, 404, nil)

	// Keep a partially entered result across a publication error. A second
	// editor cannot overwrite it or publish another editor's revision.
	stale := object{"revision": draft.Revision, "definition": definition}
	draft.Definition.Nodes = map[string]workflows.Node{"done": {Kind: "end", Result: workflows.Binding{
		Draft: &workflows.DraftInput{Kind: "json", Source: "["},
	}}}
	web.call("PUT", admin, object{"revision": draft.Revision, "published": draft.Published, "definition": draft.Definition}, 200, &draft)
	web.call("PUT", admin, stale, 409, nil)
	web.call("POST", admin+"/publish", object{"revision": stale["revision"], "active": true}, 409, nil)
	var failure struct{ Issue workflows.Issue }
	web.call("POST", admin+"/publish", object{"revision": draft.Revision, "active": true}, 400, &failure)
	var reopened workflows.Draft
	web.call("GET", admin, nil, 200, &reopened)
	pending := reopened.Definition.Nodes["done"].Result.Draft
	if failure.Issue.Node != "done" || failure.Issue.Input != "result" || reopened.Published != 0 ||
		reopened.Revision != draft.Revision || pending == nil || pending.Source != "[" {
		t.Fatal(failure, reopened)
	}
	web.call("GET", runs, nil, 200, &history)
	if len(history.Items) != 4 || history.Items[0].ID != second.ID {
		t.Fatal("withdrawn workflow accepted a new run", history)
	}

	// Exercise the real session codec and database with a loop nested in a
	// fork. A newer draft must not change the active call signature.
	const graph = "/api/web/admin/workflows/parallelReview"
	branch := json.RawMessage(`{"revision":0,"definition":{"label":"Parallel","object":"Ticket","scope":"object",
	"parameters":{"items":{"kind":"text[]"}},"start":"split","nodes":{"split":{"kind":"parallel","next":"finish","branches":[
	{"start":"each","nodes":{"each":{"kind":"foreach","items":{"ref":"input.items"},"limit":5,"body":{"start":"pause","nodes":{"pause":{"kind":"wait","seconds":10}}}}}},
	{"start":"approval","nodes":{"approval":{"kind":"approval","assignee":{"ref":"context.actor"}}}}
	]},"finish":{"kind":"end"}}}}`)
	var nested workflows.Draft
	web.call("PUT", graph, branch, 200, &nested)
	web.call("POST", graph+"/publish", object{"revision": nested.Revision, "active": true}, 200, &nested)
	nested.Definition.Parameters = nil
	web.call("PUT", graph, object{"revision": nested.Revision, "definition": nested.Definition}, 200, nil)
	web.call("GET", graph, nil, 200, &nested)
	if nested.PublishedInputs == nil || nested.PublishedInputs.Parameters["items"].Kind != "text[]" || len(nested.Definition.Nodes["split"].Branches) != 2 {
		t.Fatal(nested)
	}
	web.call("DELETE", graph, object{"revision": nested.Revision, "published": nested.Published}, 204, nil)
	web.call("GET", graph, nil, 404, nil)
	checkNamedActions(t, web, public)

	// Discovery can be stale. The browser must follow the accepted publication
	// for both a new run and a lost-response replay.
	const prompt = "/api/web/admin/workflows/inlineTicket"
	const launch = "/api/web/actions/inlineTicket/run"
	question := json.RawMessage(`{"revision":0,"definition":{"label":"Confirm","object":"Ticket","scope":"object",
	"placements":["button","api"],"start":"ask","nodes":{
	"ask":{"kind":"form","delivery":"inline","form":{"reply":{"kind":"text"}},"next":"end"},
	"end":{"kind":"end"}}}}`)
	web.call("PUT", prompt, question, 200, nil)
	web.call("POST", prompt+"/publish", object{"revision": 1, "active": true}, 200, nil)
	start.idempotencyKey = "prompt-ticket"
	var first, again struct {
		ID     string
		Inline bool
	}
	start.call("POST", launch, object{}, 202, &first)
	start.call("POST", launch, object{}, 202, &again)
	if !first.Inline || first.ID == "" || first != again {
		t.Fatal("missing inline question or duplicated launch", first, again)
	}
	public.idempotencyKey = "prompt-public-ticket"
	var api object
	public.call("POST", "/api/v1/actions/inlineTicket/run", object{}, 202, &api)
	if _, ok := api["inline"]; ok {
		t.Fatal("unexpected browser delivery flag", api)
	}
}

func checkWorkflowMonitor(t *testing.T, admin, member recordHTTPFixture, memberID string) {
	t.Helper()
	const monitor = "/api/web/admin/workflow-assignments"
	const process = "/api/web/admin/workflows/reviewJob"
	type object = map[string]any
	member.call("GET", monitor, nil, 403, nil)
	definition := object{
		"label": "Review job", "object": "JobSample", "scope": "object", "placements": []string{"button"},
		"start": "review", "nodes": object{
			"review": object{"kind": "approval", "label": "Confirm job", "assignee": object{"literal": memberID},
				"task": object{"title": "Private task"}, "next": "end", "else": "end"},
			"end": object{"kind": "end", "result": object{"literal": "original route"}},
		},
	}
	admin.call("PUT", process, object{"revision": 0, "definition": definition}, 200, nil)
	admin.call("POST", process+"/publish", object{"revision": 1, "active": true}, 200, nil)
	start := admin
	start.idempotencyKey = "review-job"
	var receipt workflows.Receipt
	start.call("POST", "/api/web/actions/reviewJob/run", object{}, 202, &receipt)
	var page struct{ Items []object }
	deadline := time.Now().Add(10 * time.Second)
	for {
		admin.call("GET", monitor+"?limit=1", nil, 200, &page)
		if len(page.Items) != 0 || time.Now().After(deadline) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if len(page.Items) != 1 {
		t.Fatal("missing assignment", page)
	}
	item := page.Items[0]
	if item["id"] != receipt.ID || item["processLabel"] != "Review job" || item["nodeLabel"] != "Confirm job" ||
		item["assigneeLabel"] != admin.get("User", memberID).Values["name"] || item["assigneeLabel"] == nil {
		t.Fatal("expected the assigned member and published captions", item)
	}
	for key := range item {
		switch key {
		case "id", "process", "processLabel", "version", "node", "nodeKind", "nodeLabel", "assigneeLabel":
		default:
			t.Fatal("unexpected monitoring field", key)
		}
	}
	reply := "/api/web/workflow-runs/" + receipt.ID + "/answer"
	answer := object{"node": "review", "values": object{"approved": true, "comment": "Private answer"}}
	admin.call("POST", reply, answer, 403, nil)
	var rejected struct{ Diagnostic diagnostics.Event }
	member.call("POST", reply, object{"node": "review", "values": object{"comment": strings.Repeat("Я", 4001)}}, 400, &rejected)
	reasons := rejected.Diagnostic.Reasons
	if len(reasons) != 2 || reasons[0].Code != "max_length" || reasons[0].Message.Params["maxLength"] != float64(4000) ||
		strings.Join(reasons[0].Target.Path, "/") != "comment" || reasons[1].Code != "required" ||
		strings.Join(reasons[1].Target.Path, "/") != "approved" || reasons[1].Target.ID != "review" {
		t.Fatal("incomplete approval diagnostics", reasons)
	}
	// Replace the graph while the member is deciding. The new publication
	// has neither the question nor the original successor.
	var draft workflows.Draft
	admin.call("POST", process+"/publish", object{"revision": receipt.Version, "active": false}, 200, &draft)
	definition["start"] = "newExit"
	definition["nodes"] = object{"newExit": object{"kind": "end", "result": object{"literal": "new route"}}}
	admin.call("PUT", process, object{"revision": draft.Revision, "definition": definition}, 200, &draft)
	admin.call("POST", process+"/publish", object{"revision": draft.Revision, "active": true}, 200, &draft)
	member.call("POST", reply, answer, 204, nil)
	admin.call("GET", monitor, nil, 200, &page)
	if page.Items == nil || len(page.Items) != 0 {
		t.Fatal("answered approval still listed", page)
	}
	deadline = time.Now().Add(10 * time.Second)
	for {
		var run workflows.Run
		admin.call("GET", "/api/web/workflow-runs/"+receipt.ID, nil, 200, &run)
		if run.Status == "completed" || time.Now().After(deadline) {
			if run.Status != "completed" || run.Version != receipt.Version || run.Version == draft.Published || run.Result != "original route" {
				t.Fatal("approval did not continue its pinned version", run)
			}
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func checkNamedActions(t *testing.T, web, public recordHTTPFixture) {
	t.Helper()
	type object = map[string]any
	const process = "/api/web/admin/workflows/dispatch"
	const settings = "/api/web/admin/workflow-actions"
	const command = "/api/v1/actions/sendTicket"
	const button = "/api/web/actions/submitTicket"
	web.call("PUT", process, object{"revision": 0, "definition": workflows.Definition{
		Label: "Dispatch", Object: "Ticket", Scope: "object", Placements: []string{"button"},
		Start: "finish", Nodes: map[string]workflows.Node{"finish": {Kind: "end"}},
	}}, 200, nil)
	web.call("POST", process+"/publish", object{"revision": 1, "active": true}, 200, nil)
	public.idempotencyKey = ""
	public.call("GET", "/api/v1/admin/workflow-actions", nil, 404, nil)
	public.call("GET", "/api/v1/admin/workflow-actions/sendTicket", nil, 404, nil)
	write := func(label string, placements ...string) object {
		return object{"revision": 0, "process": "dispatch", "settings": object{
			"label": label, "object": "Ticket", "scope": "object", "placements": placements,
		}}
	}
	invalid := write("Hidden graph", "button")
	invalid["settings"].(object)["nodes"] = object{}
	web.call("PUT", settings+"/sendTicket", invalid, 400, nil)
	api := write("Send", "api")
	api["settings"].(object)["parameters"] = object{"code": object{"kind": "text", "label": "Internal", "required": true}}
	web.call("PUT", settings+"/sendTicket", api, 200, nil)
	web.call("PUT", settings+"/sendTicket", api, 409, nil)
	both := write("Submit", "button", "api")
	both["settings"].(object)["parameters"] = api["settings"].(object)["parameters"]
	web.call("PUT", settings+"/submitTicket", both, 200, nil)
	var saved workflows.ManagedAction
	web.call("GET", settings+"/sendTicket", nil, 200, &saved)
	if saved.Process != "dispatch" || saved.Revision != 1 || saved.Published != 1 || saved.Settings.Parameters["code"].Label != "Internal" {
		t.Fatal(saved)
	}
	var spec struct{ Paths map[string]json.RawMessage }
	public.call("GET", "/api/v1/openapi.json", nil, 200, &spec)
	for _, key := range []string{"sendTicket", "submitTicket"} {
		if spec.Paths["/api/v1/actions/"+key+"/run"] == nil || spec.Paths["/api/v1/actions/"+key+"/preview"] == nil {
			t.Fatal("missing action from discovery", key)
		}
	}
	var commands struct{ Items []workflows.Action }
	public.call("GET", "/api/v1/actions", nil, 200, &commands)
	if len(commands.Items) != 2 || commands.Items[0].Key != "sendTicket" || commands.Items[0].Label != "Send" ||
		commands.Items[0].Scope != "object" || commands.Items[0].Object != "Ticket" || !commands.Items[0].Parameters["code"].Required ||
		commands.Items[0].Parameters["code"].Label != "" || commands.Items[1].Key != "submitTicket" || !commands.Items[1].Parameters["code"].Required {
		t.Fatal(commands)
	}
	web.call("POST", "/api/web/actions/sendTicket/preview", object{}, 404, nil)
	public.call("POST", "/api/v1/actions/submitTicket/preview", object{}, 400, nil)
	web.call("POST", button+"/preview", object{}, 200, nil)
	public.call("POST", command+"/preview", object{}, 400, nil)
	input := object{"values": object{"code": "test"}}
	public.call("POST", command+"/preview", input, 200, nil)
	public.call("POST", "/api/v1/actions/submitTicket/preview", input, 200, nil)
	web.call("POST", button+"/preview", input, 400, nil)
	var first, second, replay workflows.Receipt
	public.idempotencyKey = "dispatch-ticket"
	public.call("POST", command+"/run", input, 202, &first)
	public.call("POST", "/api/v1/actions/submitTicket/run", object{}, 409, nil)
	web.idempotencyKey = "dispatch-ticket-ui"
	web.call("POST", button+"/run", object{}, 202, &second)
	web.call("POST", button+"/run", object{}, 202, &replay)
	if replay != second {
		t.Fatal("unexpected second launch of a shared action", replay)
	}
	web.idempotencyKey = ""
	for _, receipt := range []workflows.Receipt{first, second} {
		var run workflows.Run
		web.call("GET", "/api/web/workflow-runs/"+receipt.ID, nil, 200, &run)
		if run.Process != "dispatch" || run.Version != 1 || run.Node != "finish" || first == second {
			t.Fatal(run)
		}
	}
	updated := write("Resend", "button")
	updated["revision"] = 1
	web.call("PUT", settings+"/sendTicket", updated, 200, nil)
	public.call("POST", command+"/run", input, 202, &replay)
	if replay != first {
		t.Fatal("lost receipt after edit", replay)
	}
	public.idempotencyKey = ""
	public.call("POST", command+"/preview", input, 404, nil)
	web.call("GET", "/api/web/actions", nil, 200, &commands)
	if len(commands.Items) != 3 || commands.Items[0].Key != "dispatch" || commands.Items[1].Label != "Resend" || commands.Items[2].Label != "Submit" || len(commands.Items[2].Parameters) != 0 {
		t.Fatal(commands)
	}
	var graph workflows.Draft
	web.call("GET", process, nil, 200, &graph)
	if graph.Revision != 1 || graph.Published != 1 || graph.Definition.Label != "Dispatch" || graph.Definition.Nodes["finish"].Kind != "end" {
		t.Fatal("editing an action changed its process", graph)
	}
	checkGlobalAction(t, web, public)
	web.call("POST", process+"/publish", object{"revision": 1, "active": false}, 200, nil)
	web.call("POST", button+"/preview", object{}, 404, nil)
	public.idempotencyKey = "after-withdrawal"
	public.call("POST", "/api/v1/actions/submitTicket/run", object{}, 404, nil)
}

func checkGlobalAction(t *testing.T, web, public recordHTTPFixture) {
	t.Helper()
	type object = map[string]any
	const settings = "/api/web/admin/workflow-actions/refresh"
	edit := object{"revision": 0, "process": "dispatch", "settings": object{
		"label": "Refresh", "scope": "global", "placements": []string{"button", "api"},
	}}
	var saved workflows.ManagedAction
	web.call("PUT", settings, edit, 200, &saved)
	if saved.Settings.Scope != "global" || saved.Settings.Object != "" {
		t.Fatal(saved)
	}
	edit["revision"] = saved.Revision
	edit["settings"].(object)["object"] = "Ticket"
	web.call("PUT", settings, edit, 400, nil)
	// A key needs grants on the target graph's object even when no row is supplied.
	var key struct{ Token string }
	web.call("POST", "/api/web/admin/api-keys", object{"name": "No grants", "scopes": []string{"records:read", "records:write"}}, 201, &key)
	restricted := public
	restricted.key = key.Token
	for _, caller := range []recordHTTPFixture{public, restricted} {
		var spec struct{ Paths map[string]json.RawMessage }
		caller.call("GET", "/api/v1/openapi.json", nil, 200, &spec)
		if (spec.Paths["/api/v1/actions/refresh/run"] != nil) != (caller.key == public.key) {
			t.Fatal("global action discovery ignored target access")
		}
	}
	var hidden struct{ Items []workflows.Action }
	restricted.call("GET", "/api/v1/actions", nil, 200, &hidden)
	if len(hidden.Items) != 0 {
		t.Fatal("actions exposed without target access", hidden)
	}
	restricted.idempotencyKey = "denied"
	restricted.call("POST", "/api/v1/actions/refresh/run", object{}, 403, nil)
	for _, client := range []recordHTTPFixture{web, public} {
		prefix := "/api/web"
		if client.key != "" {
			prefix = "/api/v1"
		}
		var page struct{ Items []workflows.Action }
		client.call("GET", prefix+"/actions", nil, 200, &page)
		found := false
		for _, action := range page.Items {
			if action.Key == "refresh" && action.Scope == "global" && action.Object == "" {
				found = true
			}
		}
		if !found {
			t.Fatal("global action missing", prefix, page)
		}
		path := prefix + "/actions/refresh"
		client.call("POST", path+"/preview", object{"id": records.NewID()}, 400, nil)
		client.call("POST", path+"/preview", object{"ids": []string{records.NewID()}}, 400, nil)
		client.call("POST", path+"/preview", object{}, 200, nil)
		client.idempotencyKey = "refresh"
		var receipt, replay workflows.Receipt
		client.call("POST", path+"/run", object{}, 202, &receipt)
		client.call("POST", path+"/run", object{}, 202, &replay)
		var run workflows.Run
		web.call("GET", "/api/web/workflow-runs/"+receipt.ID, nil, 200, &run)
		if receipt != replay || run.Process != "dispatch" || run.RecordID != "" {
			t.Fatal("unexpected global run", receipt, replay, run)
		}
	}
}
