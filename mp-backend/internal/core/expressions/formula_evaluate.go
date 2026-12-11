package expressions

import (
	"github.com/shopspring/decimal"

	"mpcrm/internal/core/records"
)

// A null input has a zero numeric payload, but stays distinct until an
// arithmetic operator consumes it. A hidden input never becomes a zero.
type numericValue struct {
	number       decimal.Decimal
	null, hidden bool
}

func numberValue(v Value) (numericValue, error) {
	if v.Kind != "integer" && v.Kind != "decimal" {
		return numericValue{}, records.ErrInvalid
	}
	if v.Inaccessible {
		return numericValue{hidden: true}, nil
	}
	if v.Data == nil {
		return numericValue{number: decimal.Zero, null: true}, nil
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

func evaluateFormulaCondition(condition *Node, resolve func(string) (Value, error)) (Truth, error) {
	left, right, err := condition.NumericOperands()
	if err != nil {
		return Unknown, err
	}
	a, err := evaluateFormula(left, resolve)
	if err != nil {
		return Unknown, err
	}
	b, err := evaluateFormula(right, resolve)
	if err != nil {
		return Unknown, err
	}
	if a.hidden || b.hidden {
		return Unknown, nil
	}
	if a.null || b.null {
		return compareNull(condition.Op, a.null, b.null), nil
	}
	return compareTruth(condition.Op, a.number.Cmp(b.number))
}

func evaluateFormula(f *Formula, resolve func(string) (Value, error)) (numericValue, error) {
	if f == nil {
		return numericValue{}, records.ErrInvalid
	}
	switch f.Op {
	case "call":
		return evaluateCall(f, resolve)
	case "number":
		return numberValue(Value{Kind: "decimal", Data: f.Number})
	case "field", "source":
		v, err := resolveValue(f, resolve)
		if err != nil {
			return numericValue{}, err
		}
		return numberValue(v)
	case "+", "-", "*":
	default:
		return numericValue{}, records.ErrInvalid
	}
	a, err := evaluateFormula(f.Left, resolve)
	if err != nil {
		return numericValue{}, err
	}
	b, err := evaluateFormula(f.Right, resolve)
	if err != nil {
		return numericValue{}, err
	}
	if a.hidden || b.hidden {
		return numericValue{hidden: true}, nil
	}
	switch f.Op {
	case "+":
		return numericValue{number: a.number.Add(b.number)}, nil
	case "-":
		return numericValue{number: a.number.Sub(b.number)}, nil
	default:
		return numericValue{number: a.number.Mul(b.number)}, nil
	}
}
