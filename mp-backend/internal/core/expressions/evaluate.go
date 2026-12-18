package expressions

import (
	"cmp"
	"slices"
	"strings"
	"time"

	"github.com/shopspring/decimal"

	"mpcrm/internal/core/records"
)

// Value describes an input already loaded by the caller. A nil Data is an
// accessible null. Relations carry the visible target UUIDs as a []string.
type Value struct {
	Kind         string
	Data         any
	Inaccessible bool
}

// Truth distinguishes an inaccessible predicate from false, even under NOT.
// Only True is a match. Missing stored values follow ordinary null semantics.
type Truth uint8

const (
	Unknown Truth = iota
	False
	True
)

func truth(b bool) Truth {
	if b {
		return True
	}
	return False
}

// Evaluate applies a parsed condition to in-memory inputs. The resolver must
// read prepared values without I/O. Callers authorize all referenced paths
// before execution, since a decisive branch can skip a later operand.
func Evaluate(root *Node, resolve func(string) (Value, error)) (Truth, error) {
	return (Environment{}).Evaluate(root, resolve)
}
func (env Environment) Evaluate(root *Node, resolve func(string) (Value, error)) (Truth, error) {
	if root == nil {
		return True, nil
	}
	switch root.Op {
	case "and", "or", "not":
		if len(root.Args) == 0 || root.Op == "not" && len(root.Args) != 1 {
			return Unknown, records.ErrInvalid
		}
		decisive := truth(root.Op == "or")
		result := truth(root.Op == "and")
		for _, child := range root.Args {
			if child == nil {
				return Unknown, records.ErrInvalid
			}
			v, err := env.Evaluate(child, resolve)
			if err != nil {
				return Unknown, err
			}
			if v == Unknown {
				result = Unknown
				continue
			}
			if root.Op == "not" {
				return truth(v == False), nil
			}
			if v == decisive {
				return v, nil
			}
		}
		return result, nil
	}
	if resolve == nil {
		return Unknown, records.ErrInvalid
	}
	if root.LeftExpr != nil || root.RightExpr != nil {
		return env.evaluateFormulaCondition(root, resolve)
	}
	left, err := resolve(root.Field)
	if err != nil {
		return Unknown, err
	}
	if root.Op == "isNull" {
		if err := Validate(root.Op, left.Kind, ""); err != nil {
			return Unknown, err
		}
		if left.Inaccessible {
			return Unknown, nil
		}
		// Null collections and empty arrays have no members. A projected
		// null is still a member, just as it is for COUNTBLANK.
		if left.Kind == "relation" || strings.HasSuffix(left.Kind, "[]") {
			switch items := left.Data.(type) {
			case nil:
				return True, nil
			case []string:
				return truth(len(items) == 0), nil
			case []any:
				return truth(len(items) == 0), nil
			default:
				return Unknown, records.ErrInvalid
			}
		}
		return truth(left.Data == nil), nil
	}
	var right Value
	path := root.Reference
	if root.Source != "" {
		path = "$source." + root.Source
	}
	if path != "" {
		if root.Op == "has" {
			return Unknown, records.ErrInvalid
		}
		right, err = resolve(path)
		if err != nil {
			return Unknown, err
		}
		if err = Validate(root.Op, left.Kind, right.Kind); err != nil {
			return Unknown, err
		}
	} else {
		right.Data, err = env.Literal(root.Op, left.Kind, root.Value)
		if err != nil {
			return Unknown, err
		}
	}
	if left.Inaccessible || right.Inaccessible {
		return Unknown, nil
	}
	if root.Op == "has" {
		ids, ok := left.Data.([]string)
		if !ok && left.Data != nil {
			return Unknown, records.ErrInvalid
		}
		return truth(slices.Contains(ids, right.Data.(string))), nil
	}
	if root.Op == "oneOf" || root.Op == "notOneOf" {
		return membership(left.Kind, left.Data, right.Data, root.Op == "notOneOf")
	}
	if item, ok := strings.CutSuffix(left.Kind, "[]"); ok {
		return membership(item, right.Data, left.Data, root.Op == "notContains")
	}
	if left.Data == nil || right.Data == nil {
		return compareNull(root.Op, left.Data == nil, right.Data == nil), nil
	}
	return compareValues(root.Op, left, right)
}

func compareValues(op string, left, right Value) (Truth, error) {
	a, ok := records.QueryScalar(left.Kind, left.Data)
	if !ok {
		return Unknown, records.ErrInvalid
	}
	b, ok := records.QueryScalar(left.Kind, right.Data)
	if !ok {
		return Unknown, records.ErrInvalid
	}
	if op == "contains" || op == "startsWith" || op == "endsWith" {
		x, y := strings.ToLower(a.(string)), strings.ToLower(b.(string))
		if op == "contains" {
			return truth(strings.Contains(x, y)), nil
		}
		if op == "endsWith" {
			return truth(strings.HasSuffix(x, y)), nil
		}
		return truth(strings.HasPrefix(x, y)), nil
	}
	return compareTruth(op, compare(left.Kind, a, b))
}

func compareNull(op string, leftNull, rightNull bool) Truth {
	equal := leftNull && rightNull
	return truth(op == "eq" && equal || op == "ne" && !equal)
}

func compareTruth(op string, order int) (Truth, error) {
	switch op {
	case "eq":
		return truth(order == 0), nil
	case "ne":
		return truth(order != 0), nil
	case "gt":
		return truth(order > 0), nil
	case "gte":
		return truth(order >= 0), nil
	case "lt":
		return truth(order < 0), nil
	case "lte":
		return truth(order <= 0), nil
	}
	return Unknown, records.ErrInvalid
}

// Only exact value matches count. A missing scalar is absent even when
// the list is empty. Inaccessible operands were handled before negation.
func membership(kind string, scalar, collection any, negative bool) (Truth, error) {
	needle, ok := records.QueryScalar(kind, scalar)
	if !ok {
		return Unknown, records.ErrInvalid
	}
	found := false
	test := func(item any) error {
		value, ok := records.QueryScalar(kind, item)
		if !ok {
			return records.ErrInvalid
		}
		// A projected list can include a readable blank. It contributes
		// to COUNTBLANK but never matches an equality test in SQL.
		if value == nil {
			return nil
		}
		if needle != nil && compare(kind, needle, value) == 0 {
			found = true
		}
		return nil
	}
	switch list := collection.(type) {
	case nil:
	case []any:
		for _, item := range list {
			if err := test(item); err != nil {
				return Unknown, err
			}
		}
	case []string:
		for _, item := range list {
			if err := test(item); err != nil {
				return Unknown, err
			}
		}
	default:
		return Unknown, records.ErrInvalid
	}
	return truth(found != negative), nil
}

// Both arguments passed the record codec. Compare decimals exactly and
// instants chronologically, including timestamps with fractional seconds.
func compare(kind string, a, b any) int {
	switch kind {
	case "integer":
		return cmp.Compare(a.(int64), b.(int64))
	case "decimal":
		x, _ := decimal.NewFromString(a.(string))
		y, _ := decimal.NewFromString(b.(string))
		return x.Cmp(y)
	case "datetime":
		x, _ := time.Parse(time.RFC3339Nano, a.(string))
		y, _ := time.Parse(time.RFC3339Nano, b.(string))
		return x.Compare(y)
	case "boolean":
		if a == b {
			return 0
		}
		return 1 // Only equality and inequality are supported.
	default:
		return strings.Compare(a.(string), b.(string))
	}
}
