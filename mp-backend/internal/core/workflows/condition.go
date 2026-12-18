package workflows

import (
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

// Condition compares two bindings from the same authorized execution frame.
// The simpler Test binding remains available for a boolean result or formula.
type Condition struct {
	Left     Binding `json:"left"`
	Operator string  `json:"operator"`
	Right    Binding `json:"right,omitzero"`
}

func (c Condition) validDraft() bool {
	if !c.Left.validOptional() || !c.Right.validOptional() {
		return false
	}
	switch c.Operator {
	case "exists":
		return c.Right.empty()
	case "eq", "ne", "gt", "gte", "lt", "lte", "contains":
		return true
	}
	return false
}

func (c Condition) compare(f Frame, check bool) (bool, error) {
	left, err := c.Left.resolve(f, "", check)
	if err != nil || left.Inaccessible {
		return false, records.ErrInvalid
	}
	if c.Operator == "exists" {
		return left.Data != nil, nil
	}
	// A literal takes its type from the other operand, including a UUID,
	// date or decimal supplied as a JSON string.
	kind := strings.TrimSuffix(left.Kind, "[]")
	right, err := c.Right.resolve(f, kind, check)
	if err != nil || right.Inaccessible {
		return false, records.ErrInvalid
	}
	if check {
		return false, expressions.Validate(c.Operator, left.Kind, right.Kind)
	}
	// Share null, decimal, collection and case-folding semantics with CRM filters.
	result, err := expressions.Evaluate(&expressions.Node{Op: c.Operator, Field: "left", Reference: "right"},
		func(key string) (expressions.Value, error) {
			if key == "left" {
				return left, nil
			}
			return right, nil
		})
	if err != nil || result == expressions.Unknown {
		return false, records.ErrInvalid
	}
	return result == expressions.True, nil
}

func (n Node) Matches(f Frame) (bool, error) {
	if n.Condition != nil {
		return n.Condition.compare(f, false)
	}
	result, err := n.Test.Value(f, "boolean")
	match, ok := result.(bool)
	if err != nil || !ok {
		return false, records.ErrInvalid
	}
	return match, nil
}
