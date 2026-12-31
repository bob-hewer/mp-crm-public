// Package expressions parses conditions once for both SQL queries and local
// evaluation. A consumer resolves paths and authorizes their use in its context.
package expressions

import (
	"encoding/json"
	"strings"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

const (
	MaxQueryJoins   = 8 // Shared by the SQL compiler and imported query filters.
	maxFilterBytes  = formula.MaxBytes
	maxFilterDepth  = formula.MaxDepth
	maxFilterNodes  = formula.MaxNodes
	maxLiteralItems = 2048
)

// Node is either a logical group with Args or a comparison with a left Field.
// The right operand can also reference a source row or request context.
type Node struct {
	Op                  string
	Args                []*Node
	Field               string
	Value               any
	Reference           string
	Source              string
	LeftExpr, RightExpr *Formula
}

func validPath(path string) bool { return formula.ValidPath(path) }

// MembershipList recognizes alternatives on exactly one link and target.
// Retain the original nodes so view publication still checks each ID and
// in-memory rules can evaluate the same alternatives independently.
func (n *Node) MembershipList() (string, []any) {
	if n.Op != "or" || len(n.Args) < 2 {
		return "", nil
	}
	field := n.Args[0].Field
	values := make([]any, 0, len(n.Args))
	for _, child := range n.Args {
		if child.Op != "has" || child.Field != field {
			return "", nil
		}
		values = append(values, child.Value)
	}
	return field, values
}

// Parse accepts the visual editor's JSON or its textual equivalent. An absent
// condition has no tree. Binding the field types happens after path resolution.
func Parse(raw json.RawMessage, text string) (*Node, error) {
	return parseFilter(raw, text, false)
}

func parseFilter(raw json.RawMessage, text string, taskRelations bool) (*Node, error) {
	if len(raw) == 0 && text == "" {
		return nil, nil
	}
	if len(raw)+len(text) > maxFilterBytes || len(raw) > 0 && text != "" {
		return nil, records.ErrInvalid
	}
	var root map[string]any
	var err error
	if text != "" {
		root, err = parseFilterText(text)
	} else {
		root, err = jsonutil.ParseObject(raw)
	}
	if err != nil {
		return nil, records.ErrInvalid
	}
	var nodes int
	return parseNode(root, 1, &nodes, taskRelations)
}

func parseNode(m map[string]any, depth int, nodes *int, taskRelations bool) (*Node, error) {
	(*nodes)++
	if depth > maxFilterDepth || *nodes > maxFilterNodes {
		return nil, records.ErrInvalid
	}
	n := new(Node)
	n.Op, _ = m["op"].(string)
	switch n.Op {
	case "and", "or", "not", "exists":
		if n.Op == "exists" {
			n.Field, _ = m["field"].(string)
			if !taskRelations || n.Field != "subtasks" && n.Field != "parentTask" {
				return nil, records.ErrInvalid
			}
			// One member scope per path. The nested condition shares the
			// outer tree's size and depth limits.
			taskRelations = false
			delete(m, "field")
		}
		children, _ := m["args"].([]any)
		if len(m) != 2 || len(children) == 0 || (n.Op == "not" || n.Op == "exists") && len(children) != 1 {
			return nil, records.ErrInvalid
		}
		for _, child := range children {
			raw, _ := child.(map[string]any)
			arg, err := parseNode(raw, depth+1, nodes, taskRelations)
			if err != nil {
				return nil, err
			}
			n.Args = append(n.Args, arg)
		}
		return n, nil
	case "eq", "ne", "lt", "lte", "gt", "gte", "contains", "startsWith", "endsWith", "has", "isNull", "oneOf", "notOneOf", "notContains":
	default:
		return nil, records.ErrInvalid
	}
	if expr, ok := m["expr"]; ok {
		if _, exists := m["field"]; exists {
			return nil, records.ErrInvalid
		}
		var err error
		n.LeftExpr, err = parseFormula(expr, n.Op, nodes)
		if err != nil {
			return nil, err
		}
	} else if n.Field, _ = m["field"].(string); !validPath(n.Field) && n.Field != metadata.PersistedOperand {
		return nil, records.ErrInvalid
	}
	if n.Op == "isNull" {
		if len(m) != 2 {
			return nil, records.ErrInvalid
		}
		return n, nil
	}
	if len(m) != 3 {
		return nil, records.ErrInvalid
	}
	switch v := m["value"].(type) {
	case map[string]any:
		if _, ok := v["context"]; ok {
			value, err := parseParameter(v)
			if err != nil || n.Op == "oneOf" || n.Op == "notOneOf" {
				return nil, records.ErrInvalid
			}
			if value.kind == "period" {
				*nodes += 2
				if depth >= maxFilterDepth || *nodes > maxFilterNodes {
					return nil, records.ErrInvalid
				}
				return periodComparison(n, value)
			}
			n.Value = value
			break
		}
		if expr, ok := v["expr"]; ok {
			if len(v) != 1 {
				return nil, records.ErrInvalid
			}
			var err error
			n.RightExpr, err = parseFormula(expr, n.Op, nodes)
			if err != nil {
				return nil, err
			}
			break
		}
		n.Reference, _ = v["field"].(string)
		n.Source, _ = v["source"].(string)
		if len(v) != 1 || !(validPath(n.Reference) || validPath(n.Source)) || n.Op == "has" {
			return nil, records.ErrInvalid
		}
	case []any:
		if n.Op != "oneOf" && n.Op != "notOneOf" || len(v) > maxLiteralItems {
			return nil, records.ErrInvalid
		}
		for _, item := range v {
			switch item.(type) {
			case bool, string, json.Number:
			default:
				return nil, records.ErrInvalid
			}
		}
		n.Value = v
	case bool, string, json.Number:
		if n.Op == "oneOf" || n.Op == "notOneOf" {
			return nil, records.ErrInvalid
		}
		n.Value = v
	default:
		return nil, records.ErrInvalid
	}
	return n, nil
}

// Validate binds a comparison to field kinds before either executor runs.
// The right kind of isNull is empty. Numeric promotion is never implicit.
func Validate(op, leftKind, rightKind string) error {
	if item, ok := strings.CutSuffix(leftKind, "[]"); ok {
		if op == "isNull" && rightKind == "" {
			return Validate("eq", item, item)
		}
		if (op == "contains" || op == "notContains") && item == rightKind {
			return Validate("eq", item, rightKind)
		}
		return records.ErrInvalid
	}
	switch leftKind {
	case "relation":
		if op == "has" && rightKind == "uuid" || op == "isNull" && rightKind == "" {
			return nil
		}
		return records.ErrInvalid
	case "text", "date", "datetime", "decimal", "integer", "boolean", "uuid", "objectType":
	default:
		return records.ErrInvalid
	}
	if (op == "oneOf" || op == "notOneOf") && rightKind == leftKind+"[]" {
		return nil
	}
	if op == "isNull" && rightKind == "" {
		return nil
	}
	if leftKind != rightKind {
		return records.ErrInvalid
	}
	switch op {
	case "eq", "ne":
		return nil
	case "lt", "lte", "gt", "gte":
		if leftKind != "boolean" && leftKind != "uuid" && leftKind != "objectType" {
			return nil
		}
	case "startsWith", "endsWith", "contains":
		if leftKind == "text" {
			return nil
		}
	}
	return records.ErrInvalid
}

// Literal validates the operand with the same representation as record values.
// Only an accessible field can evaluate to null. The syntax uses isNull.
func Literal(op, kind string, raw any) (any, error) {
	rightKind := kind
	switch op {
	case "has":
		rightKind = "uuid"
	case "oneOf", "notOneOf":
		rightKind = kind + "[]"
	case "contains", "notContains":
		rightKind = strings.TrimSuffix(kind, "[]")
	}
	if err := Validate(op, kind, rightKind); err != nil {
		return nil, err
	}
	if item, ok := strings.CutSuffix(rightKind, "[]"); ok {
		values, ok := raw.([]any)
		if !ok || len(values) > maxLiteralItems {
			return nil, records.ErrInvalid
		}
		normalized := make([]any, len(values))
		for i, x := range values {
			value, ok := records.QueryScalar(item, x)
			if !ok || value == nil {
				return nil, records.ErrInvalid
			}
			normalized[i] = value
		}
		return normalized, nil
	}
	v, ok := records.QueryScalar(rightKind, raw)
	if !ok || v == nil {
		return nil, records.ErrInvalid
	}
	return v, nil
}
