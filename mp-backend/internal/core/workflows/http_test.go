package workflows

import (
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
)

func TestWorkflowHTTPPayload(t *testing.T) {
	frame := Frame{}
	actor := records.NewID()
	frame.Put("context.actor", "uuid", actor)
	frame.Put("input.items", "text[]", []any{"one", "two"})
	timeout := 5
	n := Node{
		Kind: "http", Destination: records.NewID(),
		HTTP: &HTTPOptions{
			TimeoutSeconds: &timeout,
			Body:           Binding{Ref: "input.items"},
			Headers:        Bindings{"X-Correlation-ID": {Ref: "context.actor"}, "Content-Language": {Literal: json.RawMessage(`"en-US"`)}},
		},
	}
	if issue := n.draftIssue(); issue != "" {
		t.Fatal(issue)
	}
	if issue := n.validate(nil, nil, frame, "post"); issue != "" {
		t.Fatal(issue)
	}
	payload, err := n.HTTPPayload(frame, nil)
	if err != nil || string(payload.Body) != `["one","two"]` || payload.TimeoutSeconds != 5 ||
		payload.Headers["X-Correlation-ID"] != actor || payload.Headers["Content-Language"] != "en-US" {
		t.Fatal(payload, err)
	}
	n.HTTP.Body = Binding{Literal: json.RawMessage(`{"a":42}`)}
	if p, err := n.HTTPPayload(frame, nil); err != nil || string(p.Body) != `{"a":42}` {
		t.Fatal(p, err)
	}
	n.With = Bindings{"ids": {Ref: "input.items"}}
	if issue := n.draftIssue(); issue != "http" {
		t.Fatal("accepted ambiguous request")
	}
	n.HTTP = nil
	if p, err := n.HTTPPayload(frame, nil); err != nil || string(p.Body) != `{"ids":["one","two"]}` {
		t.Fatal(p, err)
	}
}

func TestWorkflowHTTPRejectsInvalidMetadata(t *testing.T) {
	frame := Frame{}
	frame.Put("input.language", "text", "en\r\nAuthorization: x")
	n := Node{Kind: "http", Destination: records.NewID(), HTTP: &HTTPOptions{}}
	for _, seconds := range []int{0, -1, 9} {
		n.HTTP.TimeoutSeconds = &seconds
		if n.draftIssue() == "" {
			t.Errorf("accepted timeout %d", seconds)
		}
	}
	n.HTTP.TimeoutSeconds = nil
	for _, header := range []string{"Authorization", "Idempotency-Key", "Host", "X-MP-Timestamp", "X-MP-Signature", "X-Api-Key", "accept-language"} {
		n.HTTP.Headers = Bindings{header: {Literal: json.RawMessage(`"x"`)}}
		if n.draftIssue() == "" {
			t.Errorf("accepted header %q", header)
		}
	}
	n.HTTP.Headers = Bindings{"Accept-Language": {Ref: "input.language"}}
	if _, err := n.HTTPPayload(frame, nil); err == nil {
		t.Fatal("unsafe header via reference")
	}
	n.HTTP.Headers = Bindings{"X-Request-ID": {Literal: json.RawMessage(`"` + strings.Repeat("x", 129) + `"`)}}
	if n.validate(nil, nil, frame, "post") != "http.headers" {
		t.Fatal("oversized header")
	}
	n.HTTP = &HTTPOptions{Body: Binding{Ref: "hidden.value"}}
	if n.validate(nil, nil, frame, "post") != "http.body" {
		t.Fatal("unavailable binding")
	}
}

func TestWorkflowDirectHTTP(t *testing.T) {
	frame := Frame{}
	frame.Put("input.code", "text", "trace")
	frame.Put("input.price", "integer", int64(21))
	frame.Put("input.name", "text", "unit-price")
	timeout := 10
	n := Node{Kind: "http", HTTP: &HTTPOptions{
		Origin: "https://api.example.org", Method: "PATCH", URL: Binding{Literal: json.RawMessage(`"/items"`)},
		HeaderEntries:  []HTTPEntry{{Key: Binding{Literal: json.RawMessage(`"X-Workflow-Trace"`)}, Value: Binding{Ref: "input.code"}}},
		BodyEntries:    []HTTPEntry{{Key: Binding{Ref: "input.name"}, Value: Binding{Ref: "input.price"}}},
		TimeoutSeconds: &timeout,
	}}
	if issue := n.draftIssue(); issue != "" {
		t.Fatal(issue)
	}
	if issue := n.validate(nil, nil, frame, "fetch"); issue != "" {
		t.Fatal(issue)
	}
	if frame["fetch.status"].Kind != "integer" || frame["fetch.body"].Kind != "json" || frame["fetch.contentType"].Kind != "text" {
		t.Fatal(frame)
	}
	req, err := n.HTTPPayload(frame, nil)
	if err != nil || req.URL != "https://api.example.org/items" || req.Method != "PATCH" || req.TimeoutSeconds != 10 || req.Headers["X-Workflow-Trace"] != "trace" || string(req.Body) != `{"unit-price":21}` {
		t.Fatal(req, err)
	}
	n.Destination = records.NewID()
	if n.draftIssue() == "" {
		t.Fatal("mixed direct request and signed delivery")
	}
	n.Destination = ""
	n.HTTP.BodyEntries = nil
	n.With = Bindings{"legacy": {Ref: "input.code"}}
	if n.draftIssue() == "" {
		t.Fatal("accepted subscription body in a direct request")
	}
	n.With = nil
	if req, err = n.HTTPPayload(frame, nil); err != nil || len(req.Body) != 0 {
		t.Fatal(req, err)
	}
	n.HTTP.HeaderEntries = append(n.HTTP.HeaderEntries, HTTPEntry{Key: Binding{Ref: "input.name"}, Value: Binding{Ref: "input.code"}})
	for _, bad := range []string{"Authorization", "X-MP-Signature", "X-Api-Key", "Host", "X-Workflow-Secret", "x-workflow-trace"} {
		frame.Put("input.name", "text", bad)
		if _, err = n.HTTPPayload(frame, nil); err == nil {
			t.Errorf("accepted header %q", bad)
		}
	}
	n.HTTP.HeaderEntries = nil
	n.HTTP.Method = "CONNECT"
	if n.draftIssue() == "" {
		t.Fatal("accepted method")
	}
}

func TestWorkflowRawHTTPBodyIsNeverTruncatedOrWrapped(t *testing.T) {
	frame := Frame{}
	n := Node{Kind: "http", Destination: records.NewID(), HTTP: &HTTPOptions{BodyMode: "raw", RawBody: ` {"nested":{"value":{{input.number}}}} `}}
	frame.Put("input.number", "integer", int64(7))
	payload, err := n.HTTPPayload(frame, nil)
	if err != nil || string(payload.Body) != ` {"nested":{"value":7}} ` {
		t.Fatal(string(payload.Body), err)
	}
	n.HTTP.RawBody = "{{input.value}}"
	frame.Put("input.value", "text", strings.Repeat("я", MaxRequestBytes/2+1))
	if _, err := n.HTTPPayload(frame, nil); err == nil {
		t.Fatal("sent oversized substitution")
	}
	n.HTTP.RawBody = ""
	if _, err := n.HTTPPayload(frame, nil); err == nil {
		t.Fatal("sent an unfinished template")
	}
	n.HTTP.BodyMode = "none"
	if payload, err := n.HTTPPayload(frame, nil); err != nil || len(payload.Body) != 0 {
		t.Fatal("empty body acquired a JSON wrapper", payload, err)
	}
}
