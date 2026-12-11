package expressions

import (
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

// Preserve the input kind for registry checks. Computed decimals may exceed
// the input codec's length limit, so keep them as exact intermediate values.
type callArgument struct {
	input    Value
	computed *numericValue
}

func evaluateCall(f *Formula, resolve func(string) (Value, error)) (numericValue, error) {
	if err := ValidateCall(f.Name, f.Args); err != nil {
		return numericValue{}, err
	}
	args := make([]callArgument, len(f.Args))
	kinds := make([]string, len(f.Args))
	hidden := false
	for i, arg := range f.Args {
		switch arg.Op {
		case "field", "source":
			v, err := resolveValue(arg, resolve)
			if err != nil {
				return numericValue{}, err
			}
			args[i].input = v
			kinds[i] = v.Kind
			hidden = hidden || v.Inaccessible
		default:
			n, err := evaluateFormula(arg, resolve)
			if err != nil {
				return numericValue{}, err
			}
			args[i].computed = &n
			kinds[i] = "decimal"
			if f.Name == "ROUND" && i == 1 {
				// ValidateCall already limited this parameter to an integer literal.
				kinds[i] = "integer"
			}
			hidden = hidden || n.hidden
		}
	}
	if err := ValidateArguments(f.Name, kinds); err != nil {
		return numericValue{}, err
	}
	if hidden {
		return numericValue{hidden: true}, nil
	}
	if f.Name == "ABS" || f.Name == "ROUND" {
		var n numericValue
		if args[0].computed != nil {
			n = *args[0].computed
		} else {
			var err error
			n, err = numberValue(args[0].input)
			if err != nil {
				return numericValue{}, err
			}
		}
		if n.null {
			return n, nil
		}
		if f.Name == "ABS" {
			n.number = n.number.Abs()
		} else {
			var places int64
			if len(f.Args) == 2 {
				places = args[1].computed.number.IntPart()
			}
			n.number = n.number.Round(int32(places))
		}
		return n, nil
	}
	a := aggregate{name: f.Name}
	if f.Name == "COUNT_DISTINCT" {
		a.distinct = map[any]struct{}{}
	}
	for _, arg := range args {
		if arg.computed != nil {
			a.addNumber(*arg.computed)
			continue
		}
		if err := a.addInput(arg.input); err != nil {
			return numericValue{}, err
		}
	}
	return a.result()
}

// Stream collection values through the same reduction as scalar arguments.
// Only COUNT_DISTINCT needs additional memory proportional to its input.
type aggregate struct {
	name           string
	present, blank int64
	distinct       map[any]struct{}
	number         decimal.Decimal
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
