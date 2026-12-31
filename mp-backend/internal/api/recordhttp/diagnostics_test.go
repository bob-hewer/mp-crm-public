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
	if e != nil || id == "" || strings.Count(buf.String(), id) != 1 || event.EventID != id || strings.Contains(string(wire), "private") || len(event.Reasons) != 2 {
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

func TestWorkflowDiagnosticAddressesEachRejectedCell(t *testing.T) {
	params := workflows.Parameters{
		"lines": {Kind: "json[]", Label: "Lines", Columns: workflows.Parameters{
			"qty":   {Kind: "integer", Required: true, Label: "Quantity"},
			"email": {Kind: "text", Component: "email", Required: true},
		}},
		"title": {Kind: "text", Required: true},
	}
	frame := workflows.Frame{}
	err := params.BindInput(frame, workflows.Input{Values: map[string]any{"lines": []any{
		map[string]any{"qty": "secret value", "email": "bad email"},
		map[string]any{"secret key": false},
	}}})
	event := Failure(err).Diagnostic("", "start")
	raw, _ := json.Marshal(event)
	if len(frame) != 0 || event == nil || len(event.Reasons) != 6 || strings.Contains(string(raw), "secret") {
		t.Fatalf("frame=%+v reasons=%s", frame, raw)
	}
	for index, want := range []string{"lines/0/email:invalid_email", "lines/0/qty:invalid_integer", "lines/1:unknown_property", "lines/1/email:required", "lines/1/qty:required", "title:required"} {
		r := event.Reasons[index]
		if got := strings.Join(r.Target.Path, "/") + ":" + r.Message.Key; got != want || r.Row != []int{1, 1, 2, 2, 2, 0}[index] {
			t.Errorf("got %+v want %s", r, want)
		}
	}
}

func TestWorkflowDiagnosticCountsOmittedRows(t *testing.T) {
	params := workflows.Parameters{"emails": {Kind: "text[]", Component: "multi_email"}}
	items := make([]any, workflows.MaxIterations)
	for i := range items {
		items[i] = "invalid"
	}
	event := Failure(params.Bind(workflows.Frame{}, "input", map[string]any{"emails": items})).Diagnostic("", "start")
	if event == nil || !event.Truncated || event.Additional != 100 || len(event.Reasons) != 100 || event.Reasons[99].Row != 100 {
		t.Fatalf("incomplete truncation metadata: %+v", event)
	}
}

func TestApprovalAnswerReportsCommentLimitAndIndependentInputs(t *testing.T) {
	run := workflows.Run{Node: "review", Approval: true, Task: workflows.Task{Decision: "approve"}, Form: workflows.Parameters{
		"approved": {Kind: "boolean", Required: true},
		"comment":  {Kind: "text"},
		"items":    {Kind: "integer[]", Required: true, Label: "Products"},
	}}
	frame := workflows.Frame{}
	values := map[string]any{"approved": false, "comment": strings.Repeat("Я", 4001), "items": make([]any, workflows.MaxIterations+1)}
	problem := Failure(run.BindAnswer(frame, run.Node, values))
	event := problem.Diagnostic("", "answer")
	if len(frame) != 0 || problem.Workflow == nil || problem.Workflow.Input != "comment" || event == nil || len(event.Reasons) != 3 {
		t.Fatalf("frame=%v problem=%+v event=%+v", frame, problem, event)
	}
	for i, want := range []string{"comment:max_length", "approved:invalid_choice", "items:max_items"} {
		reason := event.Reasons[i]
		if reason.Target.ID != run.Node || strings.Join(reason.Target.Path, "/")+":"+reason.Message.Key != want {
			t.Fatalf("reason=%+v want %s", reason, want)
		}
	}
	if event.Reasons[0].Message.Params["maxLength"] != 4000 || event.Reasons[2].Message.Params["maxItems"] != workflows.MaxIterations || event.Reasons[2].Label != "Products" {
		t.Fatal(event.Reasons)
	}
	values["approved"], values["comment"], values["items"] = true, strings.Repeat("Я", 4000), []any{}
	if err := run.BindAnswer(frame, run.Node, values); err != nil || frame["review.comment"].Data != values["comment"] {
		t.Fatal("exactly 4000 characters should fit", err)
	}
}

type brokenLog struct{}

func (brokenLog) Write([]byte) (int, error) { panic("unavailable") }
func TestDiagnosticSurvivesLogFailure(t *testing.T) {
	err := &records.FieldError{Field: "name", Code: "required"}
	id := logValidation(log.New(brokenLog{}, "", 0), "PATCH", Route{Object: "Order"}, "revision", err)
	event := Failure(err).Diagnostic(id, "update")
	if id == "" || event.EventID != id || len(event.Reasons) != 1 || event.Reasons[0].Code != "required" {
		t.Fatal(event)
	}
}
