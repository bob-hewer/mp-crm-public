package recordhttp

import (
	"bytes"
	"encoding/json"
	"errors"
	"log"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

func TestDiagnosticSharesLogIDAndOnlyPublicReasons(t *testing.T) {
	err := errors.Join(&records.FieldError{Field: "phones", Path: "/phones/2/value", Code: "invalid_value", DiagnosticCode: "private", Reason: "private"},
		&records.FieldError{Field: "price", Code: "min", Params: map[string]any{"min": "12.00"}, CausedBy: []records.IssueCause{{Field: "discount"}}})
	var buf bytes.Buffer
	id := logValidation(log.New(&buf, "", 0), "PATCH", Route{Object: "Order"}, "rev", err)
	event := Failure(err).Diagnostic(id, "update")
	wire, e := json.Marshal(event)
	if e != nil || id == "" || strings.Count(buf.String(), id) != 2 || event.EventID != id || strings.Contains(string(wire), "private") || len(event.Reasons) != 2 {
		t.Fatal(buf.String(), string(wire), e)
	}
	a, b := event.Reasons[0], event.Reasons[1]
	if a.Row != 3 || strings.Join(a.Target.Path, "/") != "phones/2/value" || b.Message.Key != "min" || b.Message.Params["min"] != "12.00" || b.CausedBy[0].Target.Path[0] != "discount" {
		t.Fatal(string(wire))
	}
}

func TestJoinedWorkflowInputsKeepLogIDAndLegacyFirstIssue(t *testing.T) {
	first := &workflows.Issue{Node: "private", Input: "http.url"}
	err := errors.Join(first, &workflows.Issue{Input: "http.bodyFields"})
	var buf bytes.Buffer
	id := logValidation(log.New(&buf, "", 0), "PUT", Route{operation: "outgoing_update"}, "rev", err)
	problem := Failure(err)
	event := problem.Diagnostic(id, "outgoing_update")
	if id == "" || !strings.Contains(buf.String(), id) || strings.Contains(buf.String(), "private") || problem.Workflow != first || event == nil || event.EventID != id || len(event.Reasons) != 2 || event.Reasons[1].Target.Path[0] != "http.bodyFields" {
		t.Fatalf("log=%q event=%+v", buf.String(), event)
	}
}
