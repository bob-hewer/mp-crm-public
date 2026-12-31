package formula

import (
	"slices"
	"strconv"
	"strings"
)

// MaxDateOffset spans the first and last whole UTC seconds of years 1–9999.
const MaxDateOffset int64 = 315537897599

const MaxExponent = 100

// MaxProductLength bounds the canonical unsigned decimal (including dot)
// after every product. Even a pair of maximal factors fits numeric exactly.
const MaxProductLength = 4096

// Function is the public signature used by the editor and both executors.
type Function struct {
	Name           string            `json:"name"`
	Arguments      []Argument        `json:"arguments"`
	Result         string            `json:"result"`
	ResultHintKey  string            `json:"resultHintKey,omitempty"`
	ResultArgument int               `json:"resultArgument,omitempty"`
	ResultByKind   map[string]string `json:"resultByKind,omitempty"`
	Example        string            `json:"example"`
	Empty          string            `json:"empty"`
	Executors      []string          `json:"executors"`
}

type Argument struct {
	Name       string   `json:"name"`
	HintKey    string   `json:"hintKey"`
	Kinds      []string `json:"kinds"`
	Required   bool     `json:"required"`
	Variadic   bool     `json:"variadic"`
	WholeValue bool     `json:"wholeValue,omitempty"`
	Minimum    *int     `json:"minimum,omitempty"`
	Maximum    *int     `json:"maximum,omitempty"`
}

func functionCatalog() []Function {
	numbers := []string{"integer", "decimal"}
	numericSet := []string{"integer", "decimal", "integer[]", "decimal[]"}
	all := slices.Clone(numericSet)
	for _, k := range []string{"text", "boolean", "date", "datetime", "uuid"} {
		all = append(all, k, k+"[]")
	}
	signature := func(name, example, empty string, kinds []string, variadic bool) Function {
		arg := Argument{Name: "value", HintKey: "expression." + name + ".value", Kinds: kinds, Required: true, Variadic: variadic}
		return Function{Name: name, Arguments: []Argument{arg}, Result: "decimal", Example: example, Empty: empty, Executors: []string{"go", "sql"}}
	}
	extremum := func(name string) Function {
		kinds := append(slices.Clone(numericSet), "date", "date[]", "datetime", "datetime[]")
		fn := signature(name, name+"(deals.price)", "null", kinds, true)
		fn.ResultByKind = map[string]string{"date": "date", "date[]": "date", "datetime": "datetime", "datetime[]": "datetime"}
		return fn
	}
	round := signature("ROUND", "ROUND(price, 2)", "null", numbers, false)
	minimum, maximum := 0, DivisionScale
	round.Arguments = append(round.Arguments, Argument{Name: "places", HintKey: "expression.ROUND.places", Kinds: []string{"integer"}, Minimum: &minimum, Maximum: &maximum})
	scalar := []string{"integer", "decimal", "text", "boolean", "date", "datetime", "uuid"}
	choose := signature("IF", "IF(qty > 0, price / qty, 0)", "null", nil, false)
	choose.Arguments = []Argument{
		{Name: "condition", HintKey: "expression.IF.condition", Kinds: []string{"boolean"}, Required: true},
		{Name: "whenTrue", HintKey: "expression.IF.whenTrue", Kinds: scalar, Required: true},
		{Name: "whenFalse", HintKey: "expression.IF.whenFalse", Kinds: scalar, Required: true},
	}
	choose.ResultArgument = 2
	choose.ResultByKind = map[string]string{"text": "text", "boolean": "boolean", "date": "date", "datetime": "datetime", "uuid": "uuid"}
	same := signature("SAME_CURRENCY", "SAME_CURRENCY(priceCurrency, costCurrency)", "null", []string{"text"}, false)
	same.Arguments = append(same.Arguments, Argument{Name: "other", HintKey: "expression.SAME_CURRENCY.other", Kinds: []string{"text"}, Required: true})
	same.Result = "boolean"
	unary := func(name, example, result string, kinds []string) Function {
		fn := signature(name, example, "null", kinds, false)
		fn.Result = result
		return fn
	}
	textKinds := []string{"text"}
	textFunction := func(name, example, result string, extra ...string) Function {
		fn := unary(name, example, result, textKinds)
		for _, arg := range extra {
			fn.Arguments = append(fn.Arguments, Argument{Name: arg, HintKey: "expression." + name + "." + arg, Kinds: textKinds, Required: true})
		}
		return fn
	}
	sliceFunction := func(name, example string, substring bool) Function {
		fn := unary(name, example, "text", textKinds)
		arg := Argument{Name: "count", HintKey: "expression." + name + ".count", Kinds: numbers, Required: true, WholeValue: true, Minimum: &minimum}
		if substring {
			start := arg
			start.Name = "start"
			start.HintKey = "expression." + name + ".start"
			fn.Arguments = append(fn.Arguments, start)
			arg.Required = false
		}
		fn.Arguments = append(fn.Arguments, arg)
		return fn
	}
	concat := signature("CONCAT", "CONCAT(name, value)", "empty", scalar, true)
	concat.Result = "text"
	binaryNumber := func(name, second string) Function {
		fn := signature(name, name+"(value, "+second+")", "null", numbers, false)
		fn.Arguments = append(fn.Arguments, Argument{Name: second, HintKey: "expression." + name + "." + second, Kinds: numbers, Required: true})
		return fn
	}
	logical := func(name string) Function {
		fn := signature(name, name+"(active, paid)", "null", []string{"boolean"}, true)
		fn.Result = "boolean"
		return fn
	}
	arrays := make([]string, 0, len(scalar))
	resultKinds := map[string]string{}
	for _, k := range scalar {
		arrays = append(arrays, k+"[]")
		resultKinds[k+"[]"] = k
	}
	first := unary("FIRST", "FIRST(items.name)", "text", arrays)
	first.ResultByKind = resultKinds
	last := unary("LAST", "LAST(items.name)", "text", arrays)
	last.ResultByKind = resultKinds
	join := unary("JOIN", "JOIN(items.name, separator)", "text", arrays)
	join.Empty = "empty"
	join.Arguments = append(join.Arguments, Argument{Name: "separator", HintKey: "expression.JOIN.separator", Kinds: textKinds, Required: true})
	duration := unary("DURATION", "DURATION(14, unit)", "integer", numbers)
	duration.ResultHintKey = "expression.DURATION.result"
	duration.Arguments[0].Name = "number"
	duration.Arguments[0].HintKey = "expression.DURATION.number"
	duration.Arguments = append(duration.Arguments, Argument{Name: "unit", HintKey: "expression.DURATION.unit", Kinds: textKinds, Required: true})
	power := binaryNumber("POWER", "exponent")
	maxExponent := MaxExponent
	power.Arguments[1].WholeValue = true
	power.Arguments[1].Minimum = &minimum
	power.Arguments[1].Maximum = &maxExponent
	power.Example = "POWER(2,10)"
	test := func(name, example string, kinds []string, empty string) Function {
		fn := unary(name, example, "boolean", kinds)
		fn.Empty = empty
		return fn
	}
	today := Function{Name: "TODAY", Arguments: []Argument{}, Result: "date", Example: "TODAY()", Empty: "clock", Executors: []string{"go", "sql"}}
	now := Function{Name: "NOW", Arguments: []Argument{}, Result: "datetime", Example: "NOW()", Empty: "clock", Executors: []string{"go", "sql"}}
	dateDiff := unary("DATE_DIFF", "DATE_DIFF(factStart, factEnd)", "integer", []string{"date", "datetime"})
	dateDiff.ResultHintKey = "expression.DATE_DIFF.result"
	dateDiff.Arguments[0].Name = "start"
	dateDiff.Arguments[0].HintKey = "expression.DATE_DIFF.start"
	dateDiff.Arguments = append(dateDiff.Arguments, Argument{Name: "end", HintKey: "expression.DATE_DIFF.end", Kinds: []string{"date", "datetime"}, Required: true})
	dateArithmetic := func(name, example string) Function {
		fn := unary(name, example, "date", []string{"date", "datetime"})
		fn.ResultByKind = map[string]string{"date": "date", "datetime": "datetime"}
		fn.Arguments[0].Name = "date"
		fn.Arguments[0].HintKey = "expression." + name + ".date"
		fn.Arguments = append(fn.Arguments, Argument{Name: "duration", HintKey: "expression." + name + ".duration", Kinds: []string{"integer"}, Required: true})
		return fn
	}
	return []Function{
		duration,
		today, now,
		dateDiff,
		dateArithmetic("DATE_ADD", "DATE_ADD(createdAt, DURATION(3, unit))"),
		dateArithmetic("DATE_SUBTRACT", "DATE_SUBTRACT(TODAY(), DURATION(7, unit))"),
		join, first, last,
		test("ANY", "ANY(items.active)", []string{"boolean[]"}, "false"),
		test("ALL", "ALL(items.active)", []string{"boolean[]"}, "true"),
		power,
		binaryNumber("MOD", "divisor"),
		logical("AND"), logical("OR"),
		sliceFunction("LEFT", "LEFT(name, count)", false),
		sliceFunction("RIGHT", "RIGHT(name, count)", false),
		sliceFunction("SUBSTRING", "SUBSTRING(name, start, count)", true),
		concat,
		textFunction("CONTAINS", "CONTAINS(name, search)", "boolean", "search"),
		textFunction("REPLACE", "REPLACE(name, search, replacement)", "text", "search", "replacement"),
		textFunction("TRIM", "TRIM(name)", "text"),
		textFunction("LENGTH", "LENGTH(name)", "integer"),
		test("IS_EMPTY", "IS_EMPTY(name)", scalar, "true"),
		test("IS_NULL", "IS_NULL(price)", scalar, "true"),
		unary("NOT", "NOT(active)", "boolean", []string{"boolean"}),
		unary("CEIL", "CEIL(price)", "decimal", numbers),
		unary("FLOOR", "FLOOR(price)", "decimal", numbers),
		signature("ABS", "ABS(balance)", "null", numbers, false),
		signature("AVG", "AVG(deals.price)", "null", numericSet, true),
		signature("COUNT", "COUNT(deals)", "zero", all, true),
		signature("COUNT_DISTINCT", "COUNT_DISTINCT(deals.managerId)", "zero", all, true),
		signature("COUNTBLANK", "COUNTBLANK(deals.price)", "zero", all, true),
		choose,
		extremum("MAX"),
		extremum("MIN"),
		round,
		same,
		signature("SUM", "SUM(deals.price)", "zero", numericSet, true),
	}
}

var catalog = functionCatalog()

// Functions returns a detached snapshot so callers cannot change validation.
func Functions() []Function { return functionCatalog() }

func signatureFor(name string, count int) (Function, error) {
	for _, fn := range catalog {
		if fn.Name != name {
			continue
		}
		args := fn.Arguments
		if count > len(args) && (len(args) == 0 || !args[len(args)-1].Variadic) {
			break
		}
		if count < len(args) && args[count].Required {
			break
		}
		return fn, nil
	}
	return Function{}, ErrInvalid
}

// ValidateCall checks arity and bounded literal parameters before binding paths.
func ValidateCall(name string, args []*Formula) error {
	fn, err := signatureFor(name, len(args))
	if err != nil {
		return err
	}
	for i, spec := range fn.Arguments {
		if spec.WholeValue || spec.Minimum == nil || i >= len(args) {
			continue
		}
		v, err := strconv.Atoi(args[i].Number)
		if args[i].Op != "number" || err != nil || v < *spec.Minimum || spec.Maximum != nil && v > *spec.Maximum {
			return ErrInvalid
		}
	}
	return nil
}

// ValidateArguments binds either one collection or a series of compatible
// scalars. Numeric inputs share one exact domain, including for DISTINCT.
func ValidateArguments(name string, kinds []string) error {
	fn, err := signatureFor(name, len(kinds))
	if err != nil {
		return err
	}
	if invalidArgument(fn, kinds) >= 0 {
		return ErrInvalid
	}
	return nil
}

// invalidArgument identifies the mismatched input once arity is known.
func invalidArgument(fn Function, kinds []string) int {
	for i, k := range kinds {
		spec := fn.Arguments[min(i, len(fn.Arguments)-1)]
		if !slices.Contains(spec.Kinds, k) || len(kinds) > 1 && strings.HasSuffix(k, "[]") && !(fn.Name == "JOIN" && i == 0) {
			return i
		}
		if spec.Variadic && fn.Name != "CONCAT" && k != kinds[0] && !(NumericKind(k) && NumericKind(kinds[0])) {
			return i
		}
	}
	if fn.Name == "DATE_DIFF" && len(kinds) == 2 &&
		!(kinds[0] == "date" || kinds[0] == "datetime") ||
		fn.Name == "DATE_DIFF" && len(kinds) == 2 &&
			!(kinds[1] == "date" || kinds[1] == "datetime") {
		return 0
	}
	if fn.Name == "IF" && kinds[1] != kinds[2] && !(NumericKind(kinds[1]) && NumericKind(kinds[2])) {
		return 2
	}
	return -1
}
func NumericKind(k string) bool { return k == "integer" || k == "decimal" }

// CallResult uses the same overload information that a function picker receives.
// Variadic arguments have one shared domain after validation.
func CallResult(name string, kinds []string) (string, error) {
	if err := ValidateArguments(name, kinds); err != nil {
		return "", err
	}
	fn, _ := signatureFor(name, len(kinds))
	return callResult(fn, kinds), nil
}

func callResult(fn Function, kinds []string) string {
	if len(kinds) == 0 {
		return fn.Result
	}
	i := max(1, fn.ResultArgument) - 1
	if result := fn.ResultByKind[kinds[i]]; result != "" {
		return result
	}
	return fn.Result
}
