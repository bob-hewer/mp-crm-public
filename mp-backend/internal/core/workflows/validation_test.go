package workflows_test

import (
	"encoding/json"
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/resources"
)

func TestWorkflowLaunchExpressions(t *testing.T) {
	params := workflows.Parameters{"amount": {Kind: "integer", Required: true}, "title": {Kind: "text"}}
	frame := workflows.Frame{}
	frame.Put("context.version", "integer", int64(4))
	input := workflows.Input{
		Values:        map[string]any{"title": "literal"},
		InputBindings: workflows.Bindings{"amount": {Expression: "{context.version}"}},
	}
	if err := params.BindInput(frame, input); err != nil || frame["input.amount"].Data != int64(4) || frame["input.title"].Data != "literal" {
		t.Fatal(frame, err)
	}
	for _, source := range []string{"{input.amount}", "{unknown.result}", "true"} {
		input.InputBindings["amount"] = workflows.Binding{Expression: source}
		if err := params.BindInput(workflows.Frame{}, input); err == nil {
			t.Fatal("accepted invalid expression", source)
		}
	}
	input.InputBindings["amount"] = workflows.Binding{Expression: "{context.version}"}
	input.Values["amount"] = 4
	if err := params.BindInput(frame, input); err == nil {
		t.Fatal("accepted both a formula and a literal for one input")
	}
}

func TestPublicationRejectsAmbiguousAndUnboundedGraphs(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"qty":{"type":"integer"}}}`)}})
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct{ name, graph string }{
		{"cycle", `{"start":{"kind":"wait","seconds":1,"next":"start"}}`},
		{"dead step", `{"start":{"kind":"end"},"unused":{"kind":"end"}}`},
		{"missing branch", `{"start":{"kind":"condition","test":{"literal":true},"next":"end"},"end":{"kind":"end"}}`},
		{"foreign binding", `{"start":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"ref":"missing.name"}}}]}}`},
		{"unknown field", `{"start":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"mistake":{"literal":4}}}]}}`},
		{"mistyped literal", `{"start":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"qty":{"literal":"bad"}}}]}}`},
		{"external atomic operation", `{"start":{"kind":"compound-command","commands":[{"op":"http","object":"Note"}],"next":"end"},"end":{"kind":"end"}}`},
		{"restore without version", `{"start":{"kind":"command","commands":[{"op":"restore","object":"Note","id":{"ref":"context.actor"}}]}}`},
		{"restore with values", `{"start":{"kind":"command","commands":[{"op":"restore","object":"Note","id":{"ref":"context.actor"},"version":{"literal":1},"values":{"qty":{"literal":1}}}]}}`},
		{"task source on foreign object", `{"start":{"kind":"command","commands":[{"op":"update","object":"Note","id":{"ref":"context.actor"},"version":{"literal":1},"taskSource":{"boardId":{"literal":null}}}]}}`},
		{"ambiguous task source", `{"start":{"kind":"command","commands":[{"op":"update","object":"Task","id":{"ref":"context.actor"},"version":{"literal":1},"taskSource":{"crmObject":"Note","listId":{"ref":"context.actor"}}}]}}`},
		{"invalid task board", `{"start":{"kind":"command","commands":[{"op":"update","object":"Task","id":{"ref":"context.actor"},"version":{"literal":1},"taskSource":{"boardId":{"literal":12}}}]}}`},
		{"ambiguous read", `{"start":{"kind":"read","object":"Note","id":{"ref":"context.actor"},"query":{},"next":"done"},"done":{"kind":"end"}}`},
		{"oversized page", `{"start":{"kind":"read","object":"Note","query":{"limit":201},"next":"done"},"done":{"kind":"end"}}`},
		{"invalid offset", `{"start":{"kind":"read","object":"Note","query":{"offset":-1},"next":"done"},"done":{"kind":"end"}}`},
		{"invalid filter", `{"start":{"kind":"read","object":"Note","query":{"filter":{"op":"unknown"}},"next":"done"},"done":{"kind":"end"}}`},
		{"page type descriptor is not a value", `{"start":{"kind":"read","object":"Note","query":{},"next":"edit"},"edit":{"kind":"command","commands":[{"op":"delete","object":"Note","id":{"ref":"start.items[].id"},"version":{"literal":1}}],"next":"done"},"done":{"kind":"end"}}`},
		{"unbounded loop", `{"start":{"kind":"foreach","process":"child","items":{"ref":"input.items"},"limit":201,"next":"end"},"end":{"kind":"end"}}`},
		{"body edge leaves scope", `{"start":{"kind":"foreach","items":{"ref":"input.items"},"limit":2,"body":{"start":"a","nodes":{"a":{"kind":"wait","seconds":1,"next":"end"}}},"next":"end"},"end":{"kind":"end"}}`},
		{"body output escapes", `{"start":{"kind":"foreach","items":{"ref":"input.items"},"limit":2,"body":{"start":"a","nodes":{"a":{"kind":"command","commands":[{"op":"create","object":"Note"}]}}},"next":"end"},"end":{"kind":"end","result":{"ref":"a.id"}}}`},
		{"body cycle", `{"start":{"kind":"foreach","items":{"ref":"input.items"},"limit":2,"body":{"start":"a","nodes":{"a":{"kind":"wait","seconds":1,"next":"a"}}},"next":"end"},"end":{"kind":"end"}}`},
		{"iteration escapes", `{"start":{"kind":"foreach","items":{"ref":"input.items"},"limit":2,"body":{"start":"a","nodes":{"a":{"kind":"end"}}},"next":"end"},"end":{"kind":"end","result":{"ref":"loop.index"}}}`},
		{"inconsistent outputs", `{"start":{"kind":"condition","test":{"literal":true},"next":"left","else":"right"},"left":{"kind":"end","result":{"literal":true}},"right":{"kind":"end","result":{"literal":"bad"}}}`},
		{"missing output", `{"start":{"kind":"condition","test":{"literal":true},"next":"left","else":"right"},"left":{"kind":"end","result":{"literal":true}},"right":{"kind":"end"}}`},
		{"unknown child output", `{"start":{"kind":"call","process":"child","next":"end"},"end":{"kind":"end","result":{"ref":"start.result"}}}`},
		{"wrong context object", `{"start":{"kind":"call","process":"child","mode":"context","next":"end"},"end":{"kind":"end"}}`},
		{"missing entry", `{"start":{"kind":"foreach","items":{"literal":["a"]},"limit":1,"body":{"nodes":{}},"next":"end"},"end":{"kind":"end"}}`},
		{"literal is over limit", `{"start":{"kind":"foreach","items":{"literal":["one","two"]},"limit":1,"body":{"start":"item","nodes":{"item":{"kind":"end"}}},"next":"end"},"end":{"kind":"end"}}`},
		{"inline for someone else", `{"start":{"kind":"form","delivery":"inline","form":{"name":{"kind":"text"}},"assignee":{"ref":"context.id"},"next":"end"},"end":{"kind":"end"}}`},
		{"branch only", `{"start":{"kind":"condition","test":{"literal":true},"next":"add","else":"review"},"add":{"kind":"command","commands":[{"op":"create","object":"Note"}],"next":"review"},"review":{"kind":"approval","assignee":{"ref":"add.id"},"next":"end","else":"end"},"end":{"kind":"end"}}`},
	} {
		t.Run(test.name, func(t *testing.T) {
			d := workflows.Definition{Label: "Test", Object: "Note", Scope: "object", Parameters: workflows.Parameters{"items": {Kind: "integer[]"}}, Start: "start"}
			if err := json.Unmarshal([]byte(test.graph), &d.Nodes); err != nil {
				t.Fatal(err)
			}
			err := d.Validate(c, map[string]workflows.Definition{"child": {Scope: "object"}})
			var issue *workflows.Issue
			if !errors.As(err, &issue) || !errors.Is(err, records.ErrInvalid) || issue.Input == "" {
				t.Fatal("missing validation error", err)
			}
		})
	}
}

func TestWorkflowPublicationRequiresCompatibleHTTPBody(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"qty":{"type":"integer"}}}`)}})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, scope string
		options     workflows.HTTPOptions
		want        string
	}{
		{"no record", "object", workflows.HTTPOptions{BodyMode: "record"}, "http.bodyMode"},
		{"many records", "selection", workflows.HTTPOptions{BodyMode: "fields", BodyFields: []string{"qty"}}, "http.bodyMode"},
		{"button", "record", workflows.HTTPOptions{BodyMode: "changes"}, "http.bodyMode"},
		{"missing field", "record", workflows.HTTPOptions{BodyMode: "fields"}, "http.bodyFields"},
		{"unknown field", "record", workflows.HTTPOptions{BodyMode: "fields", BodyFields: []string{"retired"}}, "http.bodyFields"},
		{"repeated field", "record", workflows.HTTPOptions{BodyMode: "fields", BodyFields: []string{"qty", "qty"}}, "http.bodyFields"},
		{"missing template", "record", workflows.HTTPOptions{BodyMode: "raw"}, "http.rawBody"},
		{"missing source", "record", workflows.HTTPOptions{BodyMode: "raw", RawBody: "{{unknown.name}}"}, "http.rawBody"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := workflows.Definition{Label: "Send", Object: "Note", Scope: tc.scope, Placements: []string{"button"}, Start: "send",
				Nodes: map[string]workflows.Node{"send": {Kind: "http", Destination: records.NewID(), HTTP: &tc.options, Next: "done"}, "done": {Kind: "end"}}}
			if err := d.ValidateDraft(); err != nil {
				t.Fatal("cannot save unfinished settings", err)
			}
			var issue *workflows.Issue
			if _, err := d.Compile(c, nil); !errors.As(err, &issue) || issue.Node != "send" || issue.Input != tc.want {
				t.Fatal("expected", tc.want, "got", err)
			}
		})
	}
}

func TestNamedActionHTTPBodyRequiresChangeEvent(t *testing.T) {
	request := &workflows.HTTPOptions{BodyMode: "changes"}
	d := workflows.Definition{
		Object: "Note", Scope: "record", Trigger: workflows.Trigger{Events: []string{"update"}},
		Nodes: map[string]workflows.Node{
			"split": {Kind: "parallel", Branches: []workflows.Graph{{Nodes: map[string]workflows.Node{
				"notify": {Kind: "http", HTTP: request},
			}}}},
		},
	}
	for _, placement := range []string{"button", "api"} {
		a := workflows.ActionSettings{Object: "Note", Scope: "record", Placements: []string{placement}}
		var issue *workflows.Issue
		if err := a.CheckTarget(d); !errors.As(err, &issue) || issue.Input != "http.bodyMode" {
			t.Fatal("manual start accepted an event-only HTTP body", placement, err)
		}
	}
	request.BodyMode = "record"
	a := workflows.ActionSettings{Object: "Note", Scope: "record", Placements: []string{"button", "api"}}
	if err := a.CheckTarget(d); err != nil {
		t.Fatal("rejected a current-record payload", err)
	}
}
