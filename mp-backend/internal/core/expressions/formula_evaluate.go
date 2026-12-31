package expressions

import (
	"strings"
	"time"

	"github.com/shopspring/decimal"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/records"
)

// A null input has a zero numeric payload, but stays distinct until an
// arithmetic operator consumes it. A hidden input never becomes a zero.
type numericValue struct {
	number       decimal.Decimal
	null, hidden bool
}

func numberValue(v Value) (numericValue, error) {
	if v.Inaccessible {
		return numericValue{hidden: true}, nil
	}
	if !formula.NumericKind(v.Kind) {
		return numericValue{}, records.ErrInvalid
	}
	if v.Data == nil {
		return numericValue{number: decimal.Zero, null: true}, nil
	}
	// Internal results are exact decimals and may be longer than a wire literal.
	if n, ok := v.Data.(decimal.Decimal); ok && v.Kind == "decimal" {
		return numericValue{number: n}, nil
	}
	data, ok := records.QueryScalar(v.Kind, v.Data)
	if !ok {
		return numericValue{}, records.ErrInvalid
	}
	if v.Kind == "integer" {
		return numericValue{number: decimal.NewFromInt(data.(int64))}, nil
	}
	n, err := decimal.NewFromString(data.(string))
	if err != nil {
		return numericValue{}, records.ErrInvalid
	}
	return numericValue{number: n}, nil
}

// An Fx comparison needs scalar operands. Arrays enter formulas through
// explicit reductions and never become implicit text or the first element.
func compareKind(kind string) string {
	if strings.HasSuffix(kind, "[]") {
		return ""
	}
	if formula.NumericKind(kind) {
		return "decimal"
	}
	return kind
}

func (env Environment) evaluateFormulaCondition(condition *Node, resolve func(string) (Value, error)) (Truth, error) {
	if resolve != nil {
		base := resolve
		resolve = func(path string) (Value, error) {
			switch path {
			case "$clock.now":
				if env.Now.IsZero() {
					return Value{}, records.ErrInvalid
				}
				return Value{Kind: "datetime", Data: env.Now.UTC().Truncate(time.Microsecond).Format(time.RFC3339Nano)}, nil
			case "$clock.today":
				if env.Now.IsZero() {
					return Value{}, records.ErrInvalid
				}
				return Value{Kind: "date", Data: env.Now.UTC().Format(time.DateOnly)}, nil
			default:
				return base(path)
			}
		}
	}
	left, right := condition.Operands()
	a, err := evaluateFormula(left, resolve)
	if err != nil {
		return Unknown, err
	}
	if a.Inaccessible && a.Kind == "" {
		return Unknown, nil
	}
	kind := compareKind(a.Kind)
	if condition.Op == "isNull" {
		if err := Validate(condition.Op, kind, ""); err != nil {
			return Unknown, err
		}
		if a.Inaccessible {
			return Unknown, nil
		}
		return truth(a.Data == nil), nil
	}
	var b Value
	if right != nil {
		b, err = evaluateFormula(right, resolve)
		if err == nil && b.Inaccessible && b.Kind == "" {
			return Unknown, nil
		}
		if err == nil {
			err = Validate(condition.Op, kind, compareKind(b.Kind))
		}
	} else {
		b.Kind = kind
		b.Data, err = env.Literal(condition.Op, kind, condition.Value)
	}
	if err != nil {
		return Unknown, err
	}
	if a.Inaccessible || b.Inaccessible {
		return Unknown, nil
	}
	if a.Data == nil || b.Data == nil {
		return compareNull(condition.Op, a.Data == nil, b.Data == nil), nil
	}
	if kind != "decimal" {
		return compareValues(condition.Op, a, b)
	}
	x, err := numberValue(a)
	if err != nil {
		return Unknown, err
	}
	y, err := numberValue(b)
	if err != nil {
		return Unknown, err
	}
	return compareTruth(condition.Op, x.number.Cmp(y.number))
}

func evaluateFormula(f *Formula, resolve func(string) (Value, error)) (Value, error) {
	if f == nil {
		return Value{}, records.ErrInvalid
	}
	switch f.Op {
	case "call":
		return evaluateCall(f, resolve)
	case "number":
		return Value{Kind: "decimal", Data: f.Number}, nil
	case "text":
		return Value{Kind: "text", Data: f.Text}, nil
	case "concat":
		a, err := evaluateFormula(f.Left, resolve)
		if err != nil {
			return Value{}, err
		}
		b, err := evaluateFormula(f.Right, resolve)
		if err != nil {
			return Value{}, err
		}
		result := Value{Kind: "text", Inaccessible: a.Inaccessible || b.Inaccessible}
		if result.Inaccessible || a.Data == nil || b.Data == nil {
			return result, nil
		}
		left, okLeft := a.Data.(string)
		right, okRight := b.Data.(string)
		if !okLeft || !okRight {
			return Value{}, records.ErrInvalid
		}
		result.Data = left + right
		return result, nil
	case "field", "source":
		return resolveValue(f, resolve)
	case "+", "-", "*", "/", "eq", "ne", "lt", "lte", "gt", "gte":
	default:
		return Value{}, records.ErrInvalid
	}
	operand := func(child *Formula) (numericValue, error) {
		v, err := evaluateFormula(child, resolve)
		if err != nil {
			return numericValue{}, err
		}
		return numberValue(v)
	}
	a, err := operand(f.Left)
	if err != nil {
		return Value{}, err
	}
	b, err := operand(f.Right)
	if err != nil {
		return Value{}, err
	}
	result := Value{Kind: "decimal", Inaccessible: a.hidden || b.hidden}
	if !result.Inaccessible {
		switch f.Op {
		case "+":
			result.Data = a.number.Add(b.number)
		case "-":
			result.Data = a.number.Sub(b.number)
		case "*":
			result.Data, err = checkedProduct(a.number, b.number, 1)
			if err != nil {
				return Value{}, err
			}
		case "/":
			if b.number.IsZero() {
				return Value{}, ErrDivisionByZero
			}
			result.Data = a.number.DivRound(b.number, DivisionScale)
		default:
			// A bare null is distinct from numeric zero, even inside IF.
			var compared Truth
			if a.null || b.null {
				compared = compareNull(f.Op, a.null, b.null)
			} else {
				compared, err = compareTruth(f.Op, a.number.Cmp(b.number))
			}
			return Value{Kind: "boolean", Data: compared == True}, err
		}
	} else if f.Op != "+" && f.Op != "-" && f.Op != "*" && f.Op != "/" {
		result.Kind = "boolean"
	}
	return result, nil
}
