package expressions

import (
	"slices"
	"strconv"
	"strings"

	"mpcrm/internal/core/records"
)

const DivisionScale = 24

// Function is the public signature used by the editor and both executors.
type Function struct {
	Name      string     `json:"name"`
	Arguments []Argument `json:"arguments"`
	Result    string     `json:"result"`
	Example   string     `json:"example"`
	Empty     string     `json:"empty"`
	Executors []string   `json:"executors"`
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
	round := signature("ROUND", "ROUND(price, 2)", "null", numbers, false)
	minimum, maximum := 0, DivisionScale
	round.Arguments = append(round.Arguments, Argument{Name: "places", HintKey: "expression.ROUND.places", Kinds: []string{"integer"}, Minimum: &minimum, Maximum: &maximum})
	return []Function{
		signature("ABS", "ABS(balance)", "null", numbers, false),
		signature("AVG", "AVG(deals.price)", "null", numericSet, true),
		signature("COUNT", "COUNT(deals)", "zero", all, true),
		signature("COUNT_DISTINCT", "COUNT_DISTINCT(deals.managerId)", "zero", all, true),
		signature("COUNTBLANK", "COUNTBLANK(deals.price)", "zero", all, true),
		signature("MAX", "MAX(deals.price)", "null", numericSet, true),
		signature("MIN", "MIN(deals.price)", "null", numericSet, true),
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
	return Function{}, records.ErrInvalid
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
			return records.ErrInvalid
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
			return records.ErrInvalid
		}
		if spec.Variadic && k != kinds[0] && !(numericKind(k) && numericKind(kinds[0])) {
			return records.ErrInvalid
		}
	}
	return nil
}
func numericKind(k string) bool { return k == "integer" || k == "decimal" }
