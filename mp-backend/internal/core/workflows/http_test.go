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
	payload, err := n.HTTPPayload(frame)
	if err != nil || string(payload.Body) != `["one","two"]` || payload.TimeoutSeconds != 5 ||
		payload.Headers["X-Correlation-ID"] != actor || payload.Headers["Content-Language"] != "en-US" {
		t.Fatal(payload, err)
	}
	n.HTTP.Body = Binding{Literal: json.RawMessage(`{"a":42}`)}
	if p, err := n.HTTPPayload(frame); err != nil || string(p.Body) != `{"a":42}` {
		t.Fatal(p, err)
	}
	n.With = Bindings{"ids": {Ref: "input.items"}}
	if issue := n.draftIssue(); issue != "http" {
		t.Fatal("accepted ambiguous request")
	}
	n.HTTP = nil
	if p, err := n.HTTPPayload(frame); err != nil || string(p.Body) != `{"ids":["one","two"]}` {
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
	if _, err := n.HTTPPayload(frame); err == nil {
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
