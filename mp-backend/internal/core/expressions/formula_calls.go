package expressions

import (
	"strconv"
	"strings"

	"github.com/shopspring/decimal"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/fieldtypes"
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
	if f.Name == "IF" {
		condition, err := evaluateFormula(f.Args[0], resolve)
		if err != nil {
			return Value{}, err
		}
		if condition.Inaccessible {
			return Value{Inaccessible: true}, nil
		}
		if condition.Kind != "boolean" {
			return Value{}, records.ErrInvalid
		}
		index := 2
		if condition.Data != nil {
			ok, valid := condition.Data.(bool)
			if !valid {
				return Value{}, records.ErrInvalid
			}
			if ok {
				index = 1
			}
		}
		selected, err := evaluateFormula(f.Args[index], resolve)
		if err != nil || selected.Inaccessible {
			return selected, err
		}
		if _, err := CallResult(f.Name, []string{"boolean", selected.Kind, selected.Kind}); err != nil {
			return Value{}, err
		}
		if formula.NumericKind(selected.Kind) {
			n, err := numberValue(selected)
			if err != nil {
				return Value{}, err
			}
			selected.Kind = "decimal"
			if !n.null {
				selected.Data = n.number
			}
		}
		return selected, nil
	}
	args := make([]Value, len(f.Args))
	kinds := make([]string, len(f.Args))
	var result Value
	for i, arg := range f.Args {
		v, err := evaluateFormula(arg, resolve)
		if err != nil {
			return Value{}, err
		}
		if v.Inaccessible && v.Kind == "" {
			return v, nil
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
	if f.Name == "SAME_CURRENCY" {
		if args[0].Data != nil && args[1].Data != nil {
			a, ok := args[0].Data.(string)
			b, otherOK := args[1].Data.(string)
			if !ok || !otherOK {
				return Value{}, records.ErrInvalid
			}
			result.Data = fieldtypes.ValidCurrency(a) && a == b
		}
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
			var places int64
			if len(args) == 2 {
				places, err = strconv.ParseInt(f.Args[1].Number, 10, 32)
				if err != nil {
					return Value{}, records.ErrInvalid
				}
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

// ScalarReduction applies the formula engine's exact arithmetic one visible
// scalar at a time, without retaining a column's records in memory.
type ScalarReduction struct {
	input aggregate
	kind  string
}

func NewScalarReduction(name, kind string) (ScalarReduction, error) {
	switch name {
	case "SUM", "AVG", "COUNT", "MIN", "MAX":
	default:
		return ScalarReduction{}, records.ErrInvalid
	}
	if _, err := CallResult(name, []string{kind}); err != nil || strings.HasSuffix(kind, "[]") {
		return ScalarReduction{}, records.ErrInvalid
	}
	return ScalarReduction{input: aggregate{name: name}, kind: kind}, nil
}

func (r *ScalarReduction) Add(value any) error {
	return r.input.addScalar(Value{Kind: r.kind, Data: value})
}

// Result uses the same wire types as a grouped SQL reduction.
func (r ScalarReduction) Result() (any, error) {
	if r.input.name == "COUNT" {
		return r.input.present, nil
	}
	if r.kind == "date" || r.kind == "datetime" {
		return r.input.bound, nil
	}
	n, err := r.input.result()
	if err != nil || n.null {
		return nil, err
	}
	return n.number.String(), nil
}
