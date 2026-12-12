package formula

import (
	"slices"
	"strconv"
	"strings"
)

const DivisionScale = 24

// Function is the public signature used by the editor and both executors.
type Function struct {
	Name         string            `json:"name"`
	Arguments    []Argument        `json:"arguments"`
	Result       string            `json:"result"`
	ResultByKind map[string]string `json:"resultByKind,omitempty"`
	Example      string            `json:"example"`
	Empty        string            `json:"empty"`
	Executors    []string          `json:"executors"`
}

type Argument struct {
	Name     string   `json:"name"`
	HintKey  string   `json:"hintKey"`
	Kinds    []string `json:"kinds"`
	Required bool     `json:"required"`
	Variadic bool     `json:"variadic"`
	Minimum  *int     `json:"minimum,omitempty"`
	Maximum  *int     `json:"maximum,omitempty"`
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
	return []Function{
		signature("ABS", "ABS(balance)", "null", numbers, false),
		signature("AVG", "AVG(deals.price)", "null", numericSet, true),
		signature("COUNT", "COUNT(deals)", "zero", all, true),
		signature("COUNT_DISTINCT", "COUNT_DISTINCT(deals.managerId)", "zero", all, true),
		signature("COUNTBLANK", "COUNTBLANK(deals.price)", "zero", all, true),
		extremum("MAX"),
		extremum("MIN"),
		round,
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
		if count > len(args) && !args[len(args)-1].Variadic {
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
		if spec.Minimum == nil || i >= len(args) {
			continue
		}
		v, err := strconv.Atoi(args[i].Number)
		if args[i].Op != "number" || err != nil || v < *spec.Minimum || v > *spec.Maximum {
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
	for i, k := range kinds {
		spec := fn.Arguments[min(i, len(fn.Arguments)-1)]
		if !slices.Contains(spec.Kinds, k) || len(kinds) > 1 && strings.HasSuffix(k, "[]") {
			return ErrInvalid
		}
		if spec.Variadic && k != kinds[0] && !(NumericKind(k) && NumericKind(kinds[0])) {
			return ErrInvalid
		}
	}
	return nil
}
func NumericKind(k string) bool { return k == "integer" || k == "decimal" }

// CallResult uses the same overload information that a function picker receives.
// Variadic arguments have one shared domain after validation.
func CallResult(name string, kinds []string) (string, error) {
	if err := ValidateArguments(name, kinds); err != nil {
		return "", err
	}
	fn, _ := signatureFor(name, len(kinds))
	if result := fn.ResultByKind[kinds[0]]; result != "" {
		return result, nil
	}
	return fn.Result, nil
}
