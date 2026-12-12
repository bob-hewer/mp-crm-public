package expressions

import (
	"strconv"
	"strings"

	"github.com/shopspring/decimal"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/records"
)

func resolveValue(f *Formula, resolve func(string) (Value, error)) (Value, error) {
	if f.Op == "source" {
		return resolve("$source." + f.Source)
	}
	return resolve(f.Field)
}

func evaluateCall(f *Formula, resolve func(string) (Value, error)) (Value, error) {
	if err := ValidateCall(f.Name, f.Args); err != nil {
		return Value{}, err
	}
	args := make([]Value, len(f.Args))
	kinds := make([]string, len(f.Args))
	var result Value
	for i, arg := range f.Args {
		v, err := evaluateFormula(arg, resolve)
		if err != nil {
			return Value{}, err
		}
		args[i], kinds[i] = v, v.Kind
		result.Inaccessible = result.Inaccessible || v.Inaccessible
	}
	if f.Name == "ROUND" && len(kinds) == 2 {
		kinds[1] = "integer"
	}
	kind, err := formula.CallResult(f.Name, kinds)
	if err != nil {
		return Value{}, recordError(err)
	}
	result.Kind = kind
	if result.Inaccessible {
		return result, nil
	}
	if f.Name == "ABS" || f.Name == "ROUND" {
		n, err := numberValue(args[0])
		if err != nil || n.null {
			return result, err
		}
		if f.Name == "ABS" {
			result.Data = n.number.Abs()
		} else {
			var places int
			if len(args) == 2 {
				// ValidateCall already required a bounded integer literal.
				places, _ = strconv.Atoi(f.Args[1].Number)
			}
			result.Data = n.number.Round(int32(places))
		}
		return result, nil
	}
	a := aggregate{name: f.Name}
	if f.Name == "COUNT_DISTINCT" {
		a.distinct = map[any]struct{}{}
	}
	for _, arg := range args {
		if err := a.addInput(arg); err != nil {
			return Value{}, err
		}
	}
	if kind == "date" || kind == "datetime" {
		result.Data = a.bound
		return result, nil
	}
	n, err := a.result()
	if err == nil && !n.null {
		result.Data = n.number
	}
	return result, err
}

// Stream collection values through the same reduction as scalar arguments.
// Only COUNT_DISTINCT needs additional memory proportional to its input.
type aggregate struct {
	name           string
	present, blank int64
	distinct       map[any]struct{}
	number         decimal.Decimal
	bound          any
}

func (a *aggregate) addInput(v Value) error {
	kind, collection := strings.CutSuffix(v.Kind, "[]")
	if !collection {
		return a.addScalar(v)
	}
	add := func(x any) error { return a.addScalar(Value{Kind: kind, Data: x}) }
	switch list := v.Data.(type) {
	case nil:
	case []any:
		for _, item := range list {
			if err := add(item); err != nil {
				return err
			}
		}
	case []string:
		for _, item := range list {
			if err := add(item); err != nil {
				return err
			}
		}
	default:
		return records.ErrInvalid
	}
	return nil
}

func (a *aggregate) addScalar(v Value) error {
	if formula.NumericKind(v.Kind) {
		n, err := numberValue(v)
		if err != nil {
			return err
		}
		a.addNumber(n)
		return nil
	}
	if v.Data == nil {
		a.blank++
		return nil
	}
	data, ok := records.QueryScalar(v.Kind, v.Data)
	if !ok {
		return records.ErrInvalid
	}
	if a.name == "MIN" || a.name == "MAX" {
		if a.bound == nil || a.name == "MIN" && compare(v.Kind, data, a.bound) < 0 || a.name == "MAX" && compare(v.Kind, data, a.bound) > 0 {
			a.bound = data
		}
	}
	a.present++
	if a.distinct != nil {
		a.distinct[data] = struct{}{}
	}
	return nil
}

func (a *aggregate) addNumber(n numericValue) {
	if n.null {
		a.blank++
		return
	}
	switch a.name {
	case "COUNT_DISTINCT":
		a.distinct[n.number.String()] = struct{}{}
	case "SUM", "AVG":
		a.number = a.number.Add(n.number)
	case "MIN":
		if a.present == 0 || n.number.LessThan(a.number) {
			a.number = n.number
		}
	case "MAX":
		if a.present == 0 || n.number.GreaterThan(a.number) {
			a.number = n.number
		}
	}
	a.present++
}

func (a *aggregate) result() (numericValue, error) {
	switch a.name {
	case "COUNT":
		a.number = decimal.NewFromInt(a.present)
	case "COUNTBLANK":
		a.number = decimal.NewFromInt(a.blank)
	case "COUNT_DISTINCT":
		a.number = decimal.NewFromInt(int64(len(a.distinct)))
	case "MIN", "MAX", "AVG":
		if a.present == 0 {
			return numericValue{number: decimal.Zero, null: true}, nil
		}
		if a.name == "AVG" {
			a.number = a.number.DivRound(decimal.NewFromInt(a.present), DivisionScale)
		}
	case "SUM":
	default:
		return numericValue{}, records.ErrInvalid
	}
	return numericValue{number: a.number}, nil
}
