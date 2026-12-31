package workflows

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"testing"
)

func TestWorkflowParameterComponents(t *testing.T) {
	for _, invalid := range []Parameter{
		{Kind: "integer", Component: "phone"},
		{Kind: "text", Component: "email", Options: []string{"name@example.org"}},
		{Kind: "text[]", Component: "url"},
		{Kind: "json", Component: "attachments"},
		{Kind: "json", Component: "image"},
	} {
		if validParams(Parameters{"field": invalid}) {
			t.Errorf("accepted incompatible component %+v", invalid)
		}
	}
	doc := map[string]any{"schemaVersion": json.Number("1"), "doc": map[string]any{"type": "doc", "content": []any{map[string]any{"type": "paragraph", "content": []any{map[string]any{"type": "text", "text": "Hello"}}}}}}
	money := map[string]any{"value": "12.50", "currency": "USD"}
	for _, tc := range []struct {
		kind, component      string
		input, want, invalid any
	}{
		{"text", "short_text", "a", "a", "  "},
		{"text", "long_text", "a\nb", "a\nb", ""},
		{"text", "email", " User@EXAMPLE.ORG ", "User@example.org", "invalid"},
		{"text", "phone", " +14155552671 ", "+14155552671", "abc"},
		{"text", "url", " https://example.org ", "https://example.org", "relative/path"},
		{"text[]", "multi_email", []any{"u@A.ORG"}, []any{"u@a.org"}, []any{"u@a.org", "invalid"}},
		{"text[]", "multi_phone", []any{" +14155552671"}, []any{"+14155552671"}, []any{"++"}},
		{"text[]", "multi_url", []any{" https://a.org "}, []any{"https://a.org"}, []any{"file:///path"}},
		{"text[]", "string_array", []any{"a", "b"}, []any{"a", "b"}, []any{}},
		{"integer", "duration", 60, int64(60), -1},
		{"json", "currency", money, money, map[string]any{"currency": "usd", "value": "1.00"}},
		{"json", "currency", money, money, map[string]any{"currency": "EUR", "value": "invalid"}},
		{"json", "rich_text", doc, doc, map[string]any{"schemaVersion": json.Number("1"), "doc": map[string]any{"type": "doc", "content": []any{map[string]any{"type": "paragraph"}}}}},
		{"json", "rich_text", doc, doc, map[string]any{"type": "text"}},
	} {
		p := Parameter{Kind: tc.kind, Component: tc.component, Required: true}
		if !validParams(Parameters{"field": p}) || p.Equal(Parameter{Kind: p.Kind, Required: true}) {
			t.Errorf("invalid component %s", tc.component)
		}
		frame := Frame{}
		err := (Parameters{"field": p}).Bind(frame, "input", map[string]any{"field": tc.input})
		got, ok := frame["input.field"].Data, err == nil
		if !ok || !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s normalized to %#v (ok %v)", tc.component, got, ok)
		}
		rows := Parameters{"items": {Kind: "json[]", Columns: Parameters{"field": p}}}
		if err := rows.Bind(Frame{}, "input", map[string]any{"items": []any{map[string]any{"field": tc.invalid}}}); err == nil {
			t.Errorf("accepted invalid %s in collection", tc.component)
		}
	}
}

func TestWorkflowNestedNodeBudget(t *testing.T) {
	first := &Graph{Nodes: map[string]Node{"line": {Kind: "end"}}}
	second := &Graph{Nodes: map[string]Node{"line": {Kind: "end"}}}
	d := Definition{Nodes: map[string]Node{"a": {Kind: "foreach", Body: first}, "b": {Kind: "foreach", Body: second}}}
	if d.ValidateDraft() == nil {
		t.Fatal("sibling bodies reused a key")
	}
	delete(second.Nodes, "line")
	for i := 0; i < MaxNodes-3; i++ {
		second.Nodes[fmt.Sprintf("step%d", i)] = Node{Kind: "end"}
	}
	if err := d.ValidateDraft(); err != nil {
		t.Fatal(err)
	}
	first.Nodes["overflow"] = Node{Kind: "end"}
	if d.ValidateDraft() == nil {
		t.Fatal("accepted too many nested nodes")
	}
}

func TestWorkflowIterationScopeAndTaskTemplates(t *testing.T) {
	f := Frame{}
	f.Put("input.name", "text", "{{loop.item}}")
	f.Put("loop.item", "text", "outer")
	f.Put("loop.item.secret", "text", "outer binding")
	n := Node{Kind: "foreach", Limit: 2, Items: Binding{Literal: json.RawMessage(`["One","Two"]`)}}
	local, err := n.Iteration(f, 1)
	if err != nil || f["loop.item"].Data != "outer" || local["loop.item"].Data != "Two" || local["loop.index"].Data != int64(1) {
		t.Fatal("iteration", local, f, err)
	}
	if _, ok := local["loop.item.secret"]; ok {
		t.Fatal("outer binding leaked")
	}
	if done, err := n.Iteration(f, 2); done != nil || err != nil {
		t.Fatal("cursor", done, err)
	}
	task := Task{Title: "Item {{loop.index}}: {{loop.item}}", Description: "For {{input.name}}"}
	if plain, err := task.Render(local, nil); err != nil || plain != task {
		t.Fatal("changed a literal", plain, err)
	}
	task.Template = true
	if rendered, err := task.Render(local, nil); err != nil || rendered.Title != "Item 1: Two" || rendered.Description != "For {{loop.item}}" {
		t.Fatal("unexpected substitution", rendered, err)
	}
	local.Put("many", "text[]", []any{"a"})
	for _, bad := range []string{"{{unknown}}", "{{many}}", "{{loop.item", "}}"} {
		task.Title = bad
		if _, err := task.Render(local, nil); err == nil {
			t.Fatal("accepted", bad)
		}
	}
}

func TestWorkflowIncompleteDraftCannotRun(t *testing.T) {
	d := Definition{DraftTrigger: "webhook", Nodes: map[string]Node{}}
	var issue *Issue
	if err := d.ValidateDraft(); err != nil {
		t.Fatal(err)
	}
	if err := d.Validate(nil, nil); !errors.As(err, &issue) || issue.Input != "trigger.webhook" {
		t.Fatalf("unfinished source reached publication: %v", err)
	}
	for _, partial := range []DraftInput{{Kind: "expression"}, {Kind: "json", Source: "["}} {
		binding := Binding{Draft: &partial}
		if !binding.validOptional() || binding.empty() {
			t.Fatalf("lost incomplete input: %+v", partial)
		}
		for _, check := range []bool{true, false} {
			if _, err := binding.resolve(Frame{}, "", check); err == nil {
				t.Fatalf("accepted unfinished input: %+v", partial)
			}
		}
	}
}

func TestWorkflowDraftShape(t *testing.T) {
	// Empty editors, incomplete actions and unresolved targets are valid drafts.
	for _, raw := range []string{
		`{"nodes":{}}`,
		`{"nodes":{},"actionKey":"check"}`,
		`{"nodes":{},"button":{"placement":"toolbar"}}`,
		`{"nodes":{},"button":{"placement":"menu"}}`,
		`{"nodes":{},"button":{"icon":"zoom-in-filled","color":"primary"}}`,
		`{"nodes":{},"button":{"icon":"play","color":"slate"}}`,
		`{"nodes":{},"button":{"hideIcon":true,"color":"rose"}}`,
		`{"nodes":{"each":{"kind":"foreach","label":"Line items","body":{"start":"","nodes":{}}}}}`,
		`{"nodes":{"stage":{"kind":"command","next":"missing"}}}`,
		`{"nodes":{"move":{"kind":"command","delivery":"inline","commands":[{"op":"update","object":"Task","values":{"boardId":{"literal":null}}}]}}}`,
		`{"nodes":{"move":{"kind":"command","delivery":"task","commands":[{"op":"update","object":"Task","values":{"listId":{"literal":null}},"moveResponsible":{"ref":"context.actor"}}]}}}`,
		`{"scope":"selection","nodes":{"stage":{"kind":"condition","test":{"ref":"missing.value"}}}}`,
		`{"nodes":{"stage":{"kind":"command","commands":[{"op":"create","object":"Pending","values":{"title":{"literal":null}}}]}}}`,
		`{"button":{"label":"Review","icon":"bolt","color":"green","variant":"solid","iconOnly":true,"position":-100},"nodes":{"stage":{"kind":"approval","task":{"title":"Sign","description":"Check the invoice","approve":"Accept","reject":"Return"}}}}`,
		`{"nodes":{"stage":{"kind":"form","task":{"title":"Report"},"form":{"total":{"kind":"integer","label":"Line count"}}}}}`,
	} {
		var d Definition
		if err := json.Unmarshal([]byte(raw), &d); err != nil {
			t.Fatal(err)
		}
		if err := d.ValidateDraft(); err != nil {
			t.Errorf("%s: %v", raw, err)
		}
	}
	for _, raw := range []string{
		`{"nodes":{},"scope":"all"}`,
		`{"nodes":{},"button":{"placement":"sidebar"}}`,
		`{"nodes":{},"actionKey":"Invalid"}`,
		`{"nodes":{},"actionKey":"check","placements":["button"]}`,
		`{"nodes":{},"actionKey":"check","button":{"label":"Check"}}`,
		`{"nodes":{},"draftTrigger":"unknown"}`,
		`{"nodes":{"step":{"kind":"end","result":{"draft":{"kind":"json","source":"["},"literal":true}}}}`,
		`{"nodes":{"item":{"kind":"end","body":{"nodes":{}}}}}`,
		`{"nodes":{"item":{"kind":"foreach","process":"child","body":{"nodes":{}}}}}`,
		`{"nodes":{"item":{"kind":"foreach","with":{"a":{"literal":true}},"body":{"nodes":{}}}}}`,
		`{"nodes":{"item":{"kind":"foreach","body":{"nodes":{"item":{"kind":"end"}}}}}}`,
		`{"nodes":{"item":{"kind":"foreach","result":{"literal":"bad"}}}}`,
		`{"nodes":{"item":{"kind":"approval","delivery":"inline"}}}`,
		`{"nodes":{"move":{"kind":"command","delivery":"inline","commands":[{"op":"update","object":"Task","values":{"boardId":{"literal":null}},"moveResponsible":{"ref":"context.actor"}}]}}}`,
		`{"nodes":{"move":{"kind":"command","delivery":"inline","commands":[{"op":"update","object":"Task","values":{"name":{"literal":"Task"}}}]}}}`,
		`{"nodes":{"move":{"kind":"compound-command","delivery":"inline","commands":[{"op":"update","object":"Task","values":{"listId":{"literal":null}}}]}}}`,
		`{"nodes":{"item":{"kind":"approval","task":{"decision":"other"}}}}`,
		`{"nodes":{"item":{"kind":"approval","form":{"comment":{"kind":"text"}}}}}`,
		`{"nodes":{"item":{"kind":"call","mode":"context","with":{"title":{"literal":"extra"}}}}}`,
		`{"nodes":{},"parameters":{"title":{"kind":"text","options":["A","A"]}}}`,
		`{"nodes":{},"parameters":{"title":{"kind":"text","target":"Note"}}}`,
		`{"nodes":{},"parameters":{"rows":{"kind":"json[]","columns":{"nested":{"kind":"json[]","columns":{"key":{"kind":"text"}}}}}}}`,
		`{"nodes":{},"button":{"position":101}}`,
		`{"nodes":{},"button":{"variant":"absent"}}`,
		`{"nodes":{},"button":{"icon":"bad/name"}}`,
		`{"nodes":{},"button":{"icon":"check","hideIcon":true}}`,
		`{"nodes":{},"button":{"iconOnly":true,"hideIcon":true}}`,
		`{"nodes":{},"button":{"color":"#ff0000"}}`,
		`{"nodes":{},"button":{"color":"unknown"}}`,
		`{"nodes":{"stage":{"kind":"form","task":{"reject":"Dismiss"}}}}`,
		`{"nodes":{"stage":{"kind":"end","task":{"title":"Task"}}}}`,
		`{"nodes":{},"placements":["api","api"]}`,
		`{"nodes":{},"parameters":{"a":{"kind":"decimal[][]"}}}`,
		`{"nodes":{},"trigger":{"events":["bad"]}}`,
		`{"nodes":{},"trigger":{"conditions":[{"events":["bad"]}]}}`,
		`{"nodes":{},"trigger":{"events":["update"],"conditions":[{"events":["create"]}]}}`,
		`{"nodes":{},"trigger":{"conditions":[{"events":["update"],"beforeFilter":{"op":"invalid"}}]}}`,
		`{"nodes":{"Node":{"kind":"end"}}}`,
		`{"nodes":{"node":{"kind":"invalid"}}}`,
		`{"nodes":{"node":{"kind":"wait","seconds":31536001}}}`,
		`{"nodes":{"node":{"kind":"foreach","limit":201}}}`,
		`{"nodes":{"node":{"kind":"read","id":{"ref":"context.id","literal":null}}}}`,
		`{"nodes":{"node":{"kind":"command","commands":[]}}}`,
		`{"nodes":{"node":{"kind":"command","commands":[{"op":"http","object":"Pending"}]}}}`,
		`{"nodes":{"node":{"kind":"http","with":{"amount":{}}}}}`,
	} {
		var d Definition
		if err := json.Unmarshal([]byte(raw), &d); err != nil {
			t.Fatal(err)
		}
		var issue *Issue
		if err := d.ValidateDraft(); !errors.As(err, &issue) || issue.Input == "" {
			t.Errorf("accepted %s, err=%v", raw, err)
		}
	}
}
