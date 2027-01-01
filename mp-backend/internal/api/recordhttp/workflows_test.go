package recordhttp

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestWorkflowRoutes(t *testing.T) {
	run := "/workflow-runs/" + records.NewID()
	for _, tc := range []struct {
		path, methods        string
		sessionOnly, keyOnly bool
	}{
		{"/actions", "GET", false, false},
		{"/records/Note/" + records.NewID() + "/view", "POST", true, false},
		{"/actions/review/preview", "POST", false, false},
		{"/actions/review/run", "POST", false, false},
		{"/webhooks/review", "POST", false, true},
		{"/admin/workflow-assignments", "GET", true, false},
		{"/workflow-tasks/" + records.NewID() + "/cancel", "POST", true, false},
		{"/workflow-inbox", "GET", true, false},
		{"/workflow-runs", "GET", true, false},
		{"/admin/workflow-actions", "GET", true, false},
		{"/admin/workflow-actions/review", "GET, PUT", true, false},
		{"/admin/workflows", "GET", true, false},
		{"/admin/workflows/http-origins", "GET", true, false},
		{run, "GET", false, false},
		{run + "/answer", "POST", true, false},
		{run + "/retry", "POST", false, false},
		{run + "/cancel", "POST", false, false},
		{"/admin/workflows/review", "GET, PUT, DELETE", true, false},
		{"/admin/workflows/review/publish", "POST", true, false},
	} {
		route, ok := Match(tc.path)
		if !ok || !route.workflow || route.Methods != tc.methods || route.BrowserOnly() != tc.sessionOnly || route.IntegrationOnly() != tc.keyOnly {
			t.Errorf("%s matched %+v", tc.path, route)
		}
	}
	for _, path := range []string{"/actions/", "/actions/Review/preview", "/actions/a/run/", "/webhooks/a/", "/workflow-runs/", "/workflow-runs/invalid", run + "/", run + "/publish", "/admin/workflow-actions/", "/admin/workflow-actions/a/publish", "/admin/workflows/", "/admin/workflows/a/", "/admin/workflows/a/publish/"} {
		if _, ok := Match(path); ok {
			t.Errorf("accepted %s", path)
		}
	}
}

type workflowRepository = workflows.Repository

type workflowProbe struct {
	records.Repository
	workflowRepository
	draft  workflows.Draft
	input  workflows.Input
	answer workflows.Answer
	view   records.Ref
	key    string
}

func (p *workflowProbe) ObserveRecord(_ context.Context, _ iam.Principal, ref records.Ref, key string) error {
	p.view, p.key = ref, key
	return nil
}

func (p *workflowProbe) SaveWorkflow(_ context.Context, _ iam.Principal, _ string, d workflows.Draft) (workflows.Draft, error) {
	p.draft = d
	return d, nil
}

func (p *workflowProbe) DeleteWorkflow(_ context.Context, _ iam.Principal, key string, revision, published int64) error {
	p.key = key
	p.draft = workflows.Draft{Revision: revision, Published: published}
	return nil
}

func (p *workflowProbe) SetWorkflowPublication(_ context.Context, _ iam.Principal, key string, change workflows.Publication) (workflows.Draft, error) {
	p.key = key
	p.draft = workflows.Draft{Revision: change.Revision, Published: change.ResumeVersion, ExpectedPublished: change.ExpectedPublished}
	return p.draft, nil
}

func (p *workflowProbe) StartWorkflow(_ context.Context, _ iam.Principal, _, _ string, in workflows.Input, _ string) (workflows.Receipt, error) {
	p.input = in
	return workflows.Receipt{Version: 1}, nil
}

func (p *workflowProbe) RespondWorkflow(_ context.Context, _ iam.Principal, _, _ string, answer workflows.Answer) error {
	p.answer = answer
	return nil
}

func (p *workflowProbe) CancelWorkflowTask(_ context.Context, _ iam.Principal, id string, version int64) error {
	p.key = id
	p.draft.Revision = version
	return nil
}

func TestWorkflowCommandBodies(t *testing.T) {
	probe := &workflowProbe{}
	handler := &Handler{Repository: probe}
	call := func(method, path, body string, keys ...string) error {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		for _, key := range keys {
			req.Header.Add("Idempotency-Key", key)
		}
		route, ok := Match(req.URL.Path)
		if !ok {
			t.Fatal(path)
		}
		_, err := handler.Execute(httptest.NewRecorder(), req, iam.Principal{}, route)
		return err
	}
	viewID := records.NewID()
	view := "/records/Note/" + viewID + "/view"
	if call("POST", view, "") == nil || call("POST", view, "{}", "opening") == nil || call("POST", view, "", "a", "b") == nil || probe.key != "" {
		t.Fatal("invalid view signal")
	}
	if err := call("POST", view, "", "opening"); err != nil || probe.view.Object != "Note" || probe.view.ID != viewID || probe.key != "opening" {
		t.Fatal(probe.view, probe.key, err)
	}
	taskID := records.NewID()
	cancelTask := "/workflow-tasks/" + taskID + "/cancel"
	for _, bad := range []string{`{"version":3}`, `{"version":3,"confirm":false}`, `{"confirm":true}`} {
		if call("POST", cancelTask, bad) == nil || probe.key == taskID {
			t.Fatal("accepted unconfirmed cancellation", bad)
		}
	}
	if err := call("POST", cancelTask, `{"version":3,"confirm":true}`); err != nil || probe.key != taskID || probe.draft.Revision != 3 {
		t.Fatal("workflow task cancellation", probe.key, probe.draft.Revision, err)
	}
	const draft = "/admin/workflows/testAction"
	const action = `{"revision":0,"definition":{"label":"Review","object":"Ticket","scope":"record","actionKey":"review","start":"","nodes":{}}}`
	if err := call("PUT", draft, action); err != nil || probe.draft.Definition.ActionKey != "review" {
		t.Fatal("lost action subscription", probe.draft.Definition, err)
	}
	if err := call("PUT", draft, strings.Replace(action, `"review"`, `""`, 1)); err == nil {
		t.Fatal("accepted an empty action key")
	}
	for _, bad := range []string{`{"revision":3}`, `{"revision":3,"published":4}`, `{"revision":3,"published":null}`, `{"revision":1,"published":0,"other":true}`} {
		if err := call("DELETE", draft, bad); err == nil {
			t.Fatal("accepted invalid delete", bad)
		}
	}
	if err := call("DELETE", draft, `{"revision":3,"published":2}`); err != nil || probe.draft.Revision != 3 || probe.draft.Published != 2 || probe.key != "testAction" {
		t.Fatal(probe.draft, err)
	}
	if err := call("POST", draft+"/publish", `{"revision":5,"active":true,"resumeVersion":2}`); err != nil ||
		probe.key != "testAction" || probe.draft.Revision != 5 || probe.draft.Published != 2 {
		t.Fatal("resume publication", probe.draft, err)
	}
	const events = `{"revision":0,"definition":{"label":"A","object":"Ticket","scope":"record","trigger":{"conditions":[{"events":["update"],"beforeFilter":{"field":"status","op":"eq","value":"new"},"filter":{"field":"status","op":"eq","value":"paid"}},{"events":["read"]}]},"start":"","nodes":{}}}`
	if err := call("PUT", draft, events); err != nil {
		t.Fatal(err)
	}
	conditions := probe.draft.Definition.Trigger.Conditions
	if len(conditions) != 2 || !probe.draft.Definition.Trigger.HasEvent("read") || len(conditions[0].BeforeFilter) == 0 || len(conditions[0].Filter) == 0 {
		t.Fatal("lost trigger conditions", conditions)
	}
	if err := call("PUT", draft, strings.Replace(events, `"beforeFilter":`, `"unknown":`, 1)); err == nil {
		t.Fatal("accepted unknown condition member")
	}
	const loop = `{"revision":0,"definition":{"label":"A","object":"Ticket","scope":"object","triggerPosition":{"x":0,"y":1},"start":"each","nodes":{"each":{"kind":"foreach","position":{"x":-5.3,"y":0},"label":"Lines","body":{"start":"pause","nodes":{"pause":{"kind":"wait","seconds":5}}}}}}}`
	if err := call("PUT", draft, loop); err != nil {
		t.Fatal(err)
	}
	n := probe.draft.Definition.Nodes["each"]
	if n.Position == nil || n.Position.X != -5.3 || n.Label != "Lines" || n.Body == nil || n.Body.Nodes["pause"].Seconds != 5 {
		t.Fatal("lost node settings", n)
	}
	const parallel = `{"revision":0,"definition":{"label":"A","object":"Ticket","scope":"object","start":"split","nodes":{"split":{"kind":"parallel","branches":[{"start":"left","nodes":{"left":{"kind":"wait","seconds":5}}},{"start":"right","nodes":{"right":{"kind":"end"}}}]}}}}`
	if err := call("PUT", draft, parallel); err != nil || len(probe.draft.Definition.Nodes["split"].Branches) != 2 {
		t.Fatal("parallel branches", err)
	}
	for _, bad := range []string{
		strings.Replace(parallel, `"start":"right",`, "", 1),
		strings.Replace(parallel, `"seconds":5`, `"seconds":0`, 1),
		strings.Replace(loop, `"x":0,`, "", 1),
		strings.Replace(loop, `,"y":0`, "", 1),
		strings.Replace(loop, `"start":"pause",`, "", 1),
		strings.Replace(loop, `"seconds":5`, `"seconds":0`, 1),
		strings.Replace(loop, `"seconds":5`, `"unexpected":1`, 1),
	} {
		if err := call("PUT", draft, bad); err == nil {
			t.Fatal("accepted invalid nested definition", bad)
		}
	}
	const body = `{"revision":0,"definition":{"label":"A","object":"Ticket","scope":"object","start":"done","nodes":{"done":{"kind":"end","with":{"a":{"literal":null},"b":{"literal":9007199254740993}}}}}}`
	if err := call("PUT", draft, body); err != nil {
		t.Fatal(err)
	}
	bindings := probe.draft.Definition.Nodes["done"].With
	if string(bindings["a"].Literal) != "null" || string(bindings["b"].Literal) != "9007199254740993" {
		t.Fatal(bindings)
	}
	const unfinished = `{"revision":1,"definition":{"label":"A","object":"Ticket","scope":"object","start":"send","nodes":{"send":{"kind":"http","http":{"method":"POST","body":{"draft":{"kind":"json","source":"["}},"headerEntries":[{"key":{"draft":{"kind":"json","source":""}},"value":{"draft":{"kind":"expression","source":""}}}]}}}}}`
	if err := call("PUT", draft, unfinished); err != nil {
		t.Fatal(err)
	}
	http := probe.draft.Definition.Nodes["send"].HTTP
	if http == nil || http.Body.Draft == nil || http.Body.Draft.Source != "[" || len(http.HeaderEntries) != 1 ||
		http.HeaderEntries[0].Key.Draft == nil || http.HeaderEntries[0].Value.Draft == nil || http.HeaderEntries[0].Value.Draft.Kind != "expression" {
		t.Fatal("lost an unfinished request binding", http)
	}
	for _, subst := range [][2]string{
		{`"revision":0`, `"revision":null`},
		{`"revision":0`, `"revision":1.1`},
		{`"revision":0`, `"revision":0,"published":1`},
		{`"label":"A",`, ""},
		{`"label":"A"`, `"label":"A","suppressTriggers":null`},
		{`"kind":"end"`, `"kind":null`},
		{`"kind":"end"`, `"Kind":"end"`},
		{`"kind":"end"`, `"kind":"end","kind":"end"`},
		{`"literal":null`, `"unexpected":null`},
		{`"literal":null`, `"literal":null,"ref":""`},
		{`"literal":null`, `"expression":""`},
		{`"literal":null`, `"draft":{"kind":"json"}`},
		{`"literal":null`, `"draft":{"kind":"json","source":null}`},
		{`"literal":null`, `"draft":{"kind":"json","source":"","other":1}`},
		{`"literal":null`, `"draft":{"kind":"json","source":""},"literal":null`},
		{`"kind":"end"`, `"kind":"wait","seconds":0`},
		{`"kind":"end"`, `"kind":"foreach","limit":0`},
		{`"kind":"end"`, `"kind":"form","assignee":{}`},
		{`"kind":"end"`, `"kind":"condition","test":{"ref":""}`},
		{`"kind":"end"`, `"kind":"command","commands":[{"op":"create"}]`},
		{`"kind":"end"`, `"kind":"read","next":""`},
	} {
		if err := call("PUT", draft, strings.Replace(body, subst[0], subst[1], 1)); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %q, err=%v", subst[1], err)
		}
	}
	const run = "/actions/testAction/run"
	const values = `{"values":{"amount":9007199254740993}}`
	if err := call("POST", run, `{"inputBindings":{"amount":{"expression":"3 + 5"}}}`, "fx"); err != nil || probe.input.InputBindings["amount"].Expression != "3 + 5" {
		t.Fatal(err, probe.input)
	}
	if _, err := decodeWorkflowInput(map[string]any{"inputBindings": map[string]any{"amount": map[string]any{"expression": "3 + 5"}}}, false); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("integration accepted an interactive formula", err)
	}
	if err := call("POST", run, values, "request"); err != nil || probe.input.Values["amount"] != json.Number("9007199254740993") {
		t.Fatal(err, probe.input)
	}
	id := records.NewID()
	answer := "/workflow-runs/" + id + "/answer"
	if err := call("POST", answer, `{"node":"review","values":{"approved":false}}`); err != nil || probe.answer.Node != "review" || probe.answer.Values["approved"] != false {
		t.Fatal(err, probe.answer)
	}
	if err := call("POST", answer, `{"node":"review","waitRevision":3,"values":{"approved":true}}`); err != nil || probe.answer.WaitRevision != 3 {
		t.Fatal(err, probe.answer)
	}
	for _, tc := range []struct {
		path, body string
		keys       []string
	}{
		{run, values, nil},
		{run, values, []string{"a", "b"}},
		{run + "?verbose=1", values, []string{"a"}},
		{run, `{"values":[]}`, []string{"a"}},
		{run, `{"values":{},"id":"` + id + `","ids":["` + id + `"]}`, []string{"a"}},
		{run, `{"ids":[]}`, []string{"a"}},
		{run, `{"id":null}`, []string{"a"}},
		{run, `{"version":1}`, []string{"a"}},
		{"/actions/testAction/preview", values, []string{"a"}},
		{draft + "/publish", `{"revision":0,"active":true}`, nil},
		{draft + "/publish", `{"revision":1,"active":"true"}`, nil},
		{draft + "/publish", `{"revision":1,"published":2,"active":false}`, nil},
		{draft + "/publish", `{"revision":1,"published":null,"active":true}`, nil},
		{draft + "/publish", `{"revision":5,"active":false,"resumeVersion":2}`, nil},
		{draft + "/publish", `{"revision":5,"active":true,"resumeVersion":0}`, nil},
		{draft + "/publish", `{"revision":5,"active":true,"resumeVersion":null}`, nil},
		{draft + "/publish", `{"revision":5,"active":true,"resumeVersion":2,"extra":false}`, nil},
		{answer, `{"node":"review"}`, nil},
		{answer, `{"node":"review","waitRevision":0,"values":{}}`, nil},
		{answer, `{"node":"review","waitRevision":null,"values":{}}`, nil},
		{answer, `{"node":"review","waitRevision":1,"extra":true,"values":{}}`, nil},
		{answer, `{"node":"review","values":null}`, nil},
		{"/workflow-runs/" + id + "/cancel", "{}", nil},
	} {
		if err := call("POST", tc.path, tc.body, tc.keys...); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %s %s, err=%v", tc.path, tc.body, err)
		}
	}
}
