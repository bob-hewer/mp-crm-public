package expressions

import (
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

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

func parseFormulaTime(kind string, data any) (time.Time, error) {
	text, ok := data.(string)
	if !ok {
		return time.Time{}, records.ErrInvalid
	}
	layout := time.RFC3339Nano
	if kind == "date" {
		layout = time.DateOnly
	}
	return time.Parse(layout, text)
}

func evaluateCall(f *Formula, resolve func(string) (Value, error)) (Value, error) {
	if err := ValidateCall(f.Name, f.Args); err != nil {
		return Value{}, err
	}
	if f.Name == "TODAY" || f.Name == "NOW" {
		key := "$clock.now"
		if f.Name == "TODAY" {
			key = "$clock.today"
		}
		if resolve == nil {
			return Value{}, records.ErrInvalid
		}
		v, err := resolve(key)
		if err != nil {
			return Value{}, err
		}
		return v, nil
	}
	if f.Name == "AND" || f.Name == "OR" {
		result := Value{Kind: "boolean"}
		decisive := f.Name == "OR"
		unknown := false
		for _, arg := range f.Args {
			v, err := evaluateFormula(arg, resolve)
			if err != nil {
				return Value{}, err
			}
			if v.Inaccessible {
				return Value{Kind: "boolean", Inaccessible: true}, nil
			}
			if v.Kind != "boolean" {
				return Value{}, records.ErrInvalid
			}
			if v.Data == nil {
				unknown = true
				continue
			}
			flag, ok := v.Data.(bool)
			if !ok {
				return Value{}, records.ErrInvalid
			}
			if flag == decisive {
				result.Data = decisive
				return result, nil
			}
		}
		if !unknown {
			result.Data = !decisive
		}
		return result, nil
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
	switch f.Name {
	case "DURATION":
		n, err := numberValue(args[0])
		if err != nil {
			return Value{}, err
		}
		if n.null || args[1].Data == nil {
			return result, nil
		}
		unit, ok := args[1].Data.(string)
		if !ok {
			return Value{}, records.ErrInvalid
		}
		unit = strings.Trim(unit, `"`)
		factor := map[string]int64{"s": 1, "m": 60, "H": 3600, "D": 86400, "W": 604800}[unit]
		seconds := n.number.Mul(decimal.NewFromInt(factor))
		if factor == 0 || seconds.IsNegative() || seconds.GreaterThan(decimal.NewFromInt(315576000)) || !seconds.Equal(seconds.Truncate(0)) {
			return result, nil
		}
		result.Data = seconds.IntPart()
		return result, nil
	case "DATE_DIFF":
		if args[0].Data == nil || args[1].Data == nil {
			return result, nil
		}
		startKind, endKind := kinds[0], kinds[1]
		start, err := parseFormulaTime(startKind, args[0].Data)
		if err != nil {
			return Value{}, err
		}
		end, err := parseFormulaTime(endKind, args[1].Data)
		if err != nil {
			return Value{}, err
		}
		// Sub saturates at the duration limit. Separate epoch seconds and
		// fractions to round the absolute interval just once over the full date range.
		if start.After(end) {
			start, end = end, start
		}
		seconds := end.Unix() - start.Unix()
		nanos := end.Nanosecond() - start.Nanosecond()
		if nanos >= 500000000 {
			seconds++
		} else if nanos < -500000000 {
			seconds--
		}
		result.Data = seconds
		return result, nil
	case "DATE_ADD", "DATE_SUBTRACT":
		if args[0].Data == nil || args[1].Data == nil {
			return result, nil
		}
		duration, err := numberValue(args[1])
		if err != nil || duration.null {
			return result, err
		}
		if !duration.number.Equal(duration.number.Truncate(0)) {
			return result, nil
		}
		// No pair of CRM dates spans this many seconds. Reject oversized
		// offsets before conversion to int64 or negation (including MinInt64).
		if duration.number.Abs().GreaterThan(decimal.NewFromInt(formula.MaxDateOffset)) {
			return result, nil
		}
		seconds := duration.number.IntPart()
		if f.Name == "DATE_SUBTRACT" {
			seconds = -seconds
		}
		value, err := parseFormulaTime(kinds[0], args[0].Data)
		if err != nil {
			return Value{}, err
		}
		if kinds[0] == "date" && seconds%86400 != 0 {
			return result, nil
		}
		value = time.Unix(value.Unix()+seconds, int64(value.Nanosecond())).UTC()
		if value.Year() < 1 || value.Year() > 9999 {
			return result, nil
		}
		if kinds[0] == "date" {
			result.Data = value.Format(time.DateOnly)
		} else {
			result.Data = value.Format(time.RFC3339Nano)
		}
		return result, nil
	case "JOIN", "FIRST", "LAST":
		var items []any
		if args[0].Data != nil {
			var ok bool
			items, ok = args[0].Data.([]any)
			if !ok {
				return Value{}, records.ErrInvalid
			}
		}
		if f.Name != "JOIN" {
			if len(items) != 0 {
				index := 0
				if f.Name == "LAST" {
					index = len(items) - 1
				}
				result.Data = items[index]
			}
			return result, nil
		}
		if args[1].Data == nil {
			return result, nil
		}
		sep, ok := args[1].Data.(string)
		if !ok {
			return Value{}, records.ErrInvalid
		}
		parts := make([]string, 0, len(items))
		for _, item := range items {
			if item == nil {
				continue
			}
			k := strings.TrimSuffix(kinds[0], "[]")
			var text string
			if formula.NumericKind(k) {
				n, err := numberValue(Value{Kind: k, Data: item})
				if err != nil {
					return Value{}, err
				}
				text = n.number.String()
			} else {
				v, ok := records.QueryScalar(k, item)
				if !ok {
					return Value{}, records.ErrInvalid
				}
				text = fmt.Sprint(v)
			}
			if text != "" {
				parts = append(parts, text)
			}
		}
		result.Data = strings.Join(parts, sep)
		return result, nil
	case "ANY", "ALL":
		decisive := f.Name == "ANY"
		result.Data = !decisive
		if args[0].Data == nil {
			return result, nil
		}
		items, ok := args[0].Data.([]any)
		if !ok {
			return Value{}, records.ErrInvalid
		}
		for _, item := range items {
			if item == nil {
				continue
			}
			flag, ok := item.(bool)
			if !ok {
				return Value{}, records.ErrInvalid
			}
			if flag == decisive {
				result.Data = decisive
				return result, nil
			}
		}
		return result, nil
	case "POWER", "MOD":
		a, err := numberValue(args[0])
		if err != nil {
			return Value{}, err
		}
		b, err := numberValue(args[1])
		if err != nil {
			return Value{}, err
		}
		if a.null || b.null {
			return result, nil
		}
		if f.Name == "MOD" {
			if b.number.IsZero() {
				return result, nil
			}
			result.Data = a.number.Mod(b.number)
		} else {
			// Bound exact integer powers to prevent unbounded intermediate values.
			if b.number.IsNegative() || b.number.GreaterThan(decimal.NewFromInt(formula.MaxExponent)) || !b.number.Equal(b.number.Truncate(0)) {
				return result, nil
			}
			result.Data, err = checkedProduct(decimal.NewFromInt(1), a.number, b.number.IntPart())
			if err != nil {
				return Value{}, err
			}
		}
		return result, nil
	case "CONCAT":
		var text strings.Builder
		for _, arg := range args {
			if arg.Data == nil {
				continue
			}
			if formula.NumericKind(arg.Kind) {
				n, err := numberValue(arg)
				if err != nil {
					return Value{}, err
				}
				text.WriteString(n.number.String())
				continue
			}
			v, ok := records.QueryScalar(arg.Kind, arg.Data)
			if !ok {
				return Value{}, records.ErrInvalid
			}
			text.WriteString(fmt.Sprint(v))
		}
		result.Data = text.String()
		return result, nil
	case "LEFT", "RIGHT", "SUBSTRING":
		if args[0].Data == nil {
			return result, nil
		}
		text, ok := args[0].Data.(string)
		if !ok {
			return Value{}, records.ErrInvalid
		}
		chars := []rune(text)
		counts := make([]int, len(args)-1)
		for i, arg := range args[1:] {
			n, err := numberValue(arg)
			if err != nil {
				return Value{}, err
			}
			if n.null || n.number.IsNegative() || !n.number.Equal(n.number.Truncate(0)) {
				return result, nil
			}
			if n.number.GreaterThan(decimal.NewFromInt(int64(len(chars)))) {
				counts[i] = len(chars)
			} else {
				counts[i] = int(n.number.IntPart())
			}
		}
		switch f.Name {
		case "LEFT":
			result.Data = string(chars[:counts[0]])
		case "RIGHT":
			result.Data = string(chars[len(chars)-counts[0]:])
		case "SUBSTRING":
			end := len(chars)
			if len(counts) == 2 {
				end = counts[0] + min(counts[1], len(chars)-counts[0])
			}
			result.Data = string(chars[counts[0]:end])
		}
		return result, nil
	case "IS_EMPTY":
		result.Data = args[0].Data == nil || (args[0].Kind == "text" && args[0].Data == "")
		return result, nil
	case "CONTAINS", "REPLACE", "TRIM", "LENGTH":
		texts := make([]string, len(args))
		for i, arg := range args {
			if arg.Data == nil {
				return result, nil
			}
			v, ok := arg.Data.(string)
			if !ok {
				return Value{}, records.ErrInvalid
			}
			texts[i] = v
		}
		switch f.Name {
		case "CONTAINS":
			result.Data = strings.Contains(texts[0], texts[1])
		case "REPLACE":
			result.Data = texts[0]
			if texts[1] != "" {
				result.Data = strings.ReplaceAll(texts[0], texts[1], texts[2])
			}
		case "TRIM":
			result.Data = strings.Trim(texts[0], " \t\n\r\v\f")
		case "LENGTH":
			result.Data = int64(utf8.RuneCountInString(texts[0]))
		}
		return result, nil
	case "IS_NULL":
		result.Data = args[0].Data == nil
		return result, nil
	case "NOT":
		if args[0].Data == nil {
			return result, nil
		}
		b, ok := args[0].Data.(bool)
		if !ok {
			return Value{}, records.ErrInvalid
		}
		result.Data = !b
		return result, nil
	case "CEIL", "FLOOR":
		n, err := numberValue(args[0])
		if err != nil || n.null {
			return result, err
		}
		if f.Name == "CEIL" {
			result.Data = n.number.Ceil()
		} else {
			result.Data = n.number.Floor()
		}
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

// checkedProduct computes product * base^exponent. Match decimal_product's
// squaring order so both evaluators enforce the same intermediate limit.
func checkedProduct(product, base decimal.Decimal, exponent int64) (decimal.Decimal, error) {
	multiply := func(a, b decimal.Decimal) (decimal.Decimal, error) {
		n := a.Mul(b)
		if n.IsZero() {
			return decimal.Zero, nil
		}
		text := n.String()
		if len(strings.TrimPrefix(text, "-")) > formula.MaxProductLength {
			return decimal.Zero, ErrCalculationOverflow
		}
		// A value like 1.000 may remain small while its representation grows
		// exponentially across nested powers. Discard redundant scale.
		if n.Exponent() < -formula.MaxProductLength {
			return decimal.NewFromString(text)
		}
		return n, nil
	}
	var err error
	for exponent > 0 {
		if exponent%2 == 1 {
			product, err = multiply(product, base)
			if err != nil {
				return decimal.Zero, err
			}
		}
		exponent /= 2
		if exponent > 0 {
			base, err = multiply(base, base)
			if err != nil {
				return decimal.Zero, err
			}
		}
	}
	return product, nil
}
