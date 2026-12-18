package workflows

import (
	"encoding/json"
	"testing"
)

func TestWorkflowCondition(t *testing.T) {
	frame := Frame{}
	frame.Put("input.amount", "decimal", "101.0000000000001")
	frame.Put("input.tags", "text[]", []any{"one", "two"})
	frame.Put("input.caption", "text", "October")
	frame.Put("input.missing", "text", nil)
	frame.Put("loop.index", "integer", int64(4))
	for _, tt := range []struct {
		left, op, right string
		match           bool
	}{
		{"input.amount", "gt", "101", true},
		{"input.amount", "eq", "101", false},
		{"input.caption", "contains", `"TOB"`, true},
		{"input.tags", "contains", `"two"`, true},
		{"input.tags", "contains", `"tw"`, false},
		{"input.missing", "exists", "", false},
		{"loop.index", "exists", "", true},
		{"loop.index", "lte", "4", true},
	} {
		t.Run(tt.left+tt.op+tt.right, func(t *testing.T) {
			condition := &Condition{Left: Binding{Ref: tt.left}, Operator: tt.op}
			if tt.right != "" {
				condition.Right.Literal = json.RawMessage(tt.right)
			}
			n := Node{Kind: "condition", Condition: condition}
			if issue := n.draftIssue(); issue != "" {
				t.Fatal(issue)
			}
			if _, err := condition.compare(frame, true); err != nil {
				t.Fatal(err)
			}
			if match, err := n.Matches(frame); err != nil || match != tt.match {
				t.Fatalf("got %v, %v", match, err)
			}
		})
	}
}

func TestWorkflowConditionRejectsAmbiguousAndUnavailableOperands(t *testing.T) {
	f := Frame{}
	f.Put("input.active", "boolean", false)
	f.Put("input.note", "text", "ok")
	active := Binding{Ref: "input.active"}
	check := &Condition{Left: active, Operator: "exists"}
	for _, n := range []Node{
		{Kind: "condition", Test: active, Condition: check},
		{Kind: "read", Condition: check},
		{Kind: "condition", Condition: &Condition{Left: active, Operator: "exists", Right: active}},
		{Kind: "condition", Condition: &Condition{Left: active, Operator: "unknown"}},
	} {
		if issue := n.draftIssue(); issue != "condition" {
			t.Fatalf("expected a condition issue, got %q", issue)
		}
	}
	for _, condition := range []Condition{
		{Left: active, Operator: "eq", Right: Binding{Ref: "input.note"}},
		{Left: active, Operator: "gt", Right: active},
		{Left: Binding{Ref: "other.unreadable"}, Operator: "exists"},
		{Left: active, Operator: "ne"},
	} {
		if _, err := condition.compare(f, true); err == nil {
			t.Fatalf("accepted invalid condition %+v", condition)
		}
	}
	if result, err := (Node{Test: active}).Matches(f); err != nil || result {
		t.Fatal("boolean test failed", result, err)
	}
}
