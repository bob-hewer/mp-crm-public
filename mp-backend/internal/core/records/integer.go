package records

import (
	"encoding/json"
	"strings"

	"mpcrm/internal/core/fieldtypes"
)

const MaxSafeInteger = fieldtypes.MaxSafeInteger

func safeInteger(v any) (int64, bool) {
	n, code := integerValue(v)
	return n, code == ""
}
func integerValue(v any) (int64, string) {
	var n int64
	switch x := v.(type) {
	case int:
		n = int64(x)
	case int8:
		n = int64(x)
	case int16:
		n = int64(x)
	case int32:
		n = int64(x)
	case int64:
		n = x
	case uint:
		if uint64(x) > uint64(MaxSafeInteger) {
			return 0, "integer_range"
		}
		n = int64(x)
	case uint8:
		n = int64(x)
	case uint16:
		n = int64(x)
	case uint32:
		n = int64(x)
	case uint64:
		if x > uint64(MaxSafeInteger) {
			return 0, "integer_range"
		}
		n = int64(x)
	case json.Number:
		if !numberGrammar.MatchString(x.String()) || strings.ContainsAny(x.String(), ".eE") {
			return 0, "invalid_integer"
		}
		var e error
		n, e = x.Int64()
		if e != nil {
			return 0, "integer_range"
		}
	default:
		return 0, "invalid_integer"
	}
	if n < -MaxSafeInteger || n > MaxSafeInteger {
		return 0, "integer_range"
	}
	return n, ""
}

type IntegerOp string

const (
	IntegerAdd      IntegerOp = "add"
	IntegerSubtract IntegerOp = "subtract"
	IntegerMultiply IntegerOp = "multiply"
	IntegerDivide   IntegerOp = "divide"
)

// CalculateInteger applies the same exact range to both operands and the
// result. An integral operation never rounds a quotient or wraps a product.
func CalculateInteger(op IntegerOp, left, right int64) (int64, error) {
	if _, ok := safeInteger(left); !ok {
		return 0, issue("", "integer_range")
	}
	if _, ok := safeInteger(right); !ok {
		return 0, issue("", "integer_range")
	}
	var n int64
	switch op {
	case IntegerAdd:
		n = left + right
	case IntegerSubtract:
		n = left - right
	case IntegerMultiply:
		a, b := left, right
		if a < 0 {
			a = -a
		}
		if b < 0 {
			b = -b
		}
		if b > 0 && a > MaxSafeInteger/b {
			return 0, issue("", "integer_range")
		}
		n = left * right
	case IntegerDivide:
		if right == 0 {
			return 0, issue("", "division_by_zero")
		}
		if left%right != 0 {
			return 0, issue("", "non_integral")
		}
		n = left / right
	default:
		return 0, issue("", "unknown_operation")
	}
	if _, ok := safeInteger(n); !ok {
		return 0, issue("", "integer_range")
	}
	return n, nil
}
