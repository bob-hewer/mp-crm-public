package postgres

import (
	"fmt"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

// Keep each reduction local to its own input. Joining two child collections
// into the page would multiply rows and change both sums and pagination.
func (c *filterCompiler) formulaCall(f *expressions.Formula) (operand, error) {
	if err := expressions.ValidateCall(f.Name, f.Args); err != nil {
		return operand{}, err
	}
	var rows string
	guard := "TRUE"
	var choiceGuards [3]string
	kinds := make([]string, len(f.Args))
	values := make([]string, len(f.Args))
	for i, arg := range f.Args {
		if len(f.Args) == 1 && (arg.Op == "field" || arg.Op == "source") {
			key := arg.Field
			if arg.Op == "source" {
				key = arg.Source
			}
			input, kind, access, err := c.aggregateInput(key, arg.Op == "source")
			if err != nil {
				return operand{}, err
			}
			if input != "" {
				rows, kinds[i], guard = input, kind, access
				break
			}
		}
		v, err := c.formulaOperand(arg, false)
		if err != nil {
			return operand{}, err
		}
		if f.Name == "IF" {
			choiceGuards[i] = v.guard
		} else {
			guard = combineGuards(guard, v.guard)
		}
		kinds[i] = v.kind
		values[i] = "(" + v.sql + ")"
		if v.kind == "integer" || v.kind == "decimal" {
			values[i] += "::numeric"
		}
		if f.Name == "ROUND" && i == 1 {
			kinds[i] = "integer"
		}
	}
	kind, err := expressions.CallResult(f.Name, kinds)
	if err != nil {
		return operand{}, err
	}
	out := operand{guard: guard, kind: kind}
	switch f.Name {
	case "IF":
		// Both branches were bound and authorized, but only the selected branch
		// contributes row visibility. Never evaluate a hidden condition's value.
		out.sql = chooseSQL(values[0], values[1], values[2])
		if choiceGuards[1] == choiceGuards[2] {
			out.guard = combineGuards(choiceGuards[0], choiceGuards[1])
		} else {
			out.guard = guarded(choiceGuards[0], chooseSQL(values[0], choiceGuards[1], choiceGuards[2]))
		}
	case "SAME_CURRENCY":
		out.sql = sameCurrencySQL(values[0], values[1])
	case "ABS":
		out.sql = "abs(" + values[0] + ")"
	case "ROUND":
		places := "0"
		if len(values) > 1 {
			places = "(" + values[1] + ")::integer"
		}
		out.sql = "round(" + values[0] + "," + places + ")"
	default:
		if rows == "" {
			rows = "VALUES (" + strings.Join(values, "),(") + ")"
		}
		expr, err := reductionSQL(f.Name, strings.TrimSuffix(kinds[0], "[]"))
		if err != nil {
			return operand{}, err
		}
		out.sql = "(SELECT " + expr + " FROM (" + rows + ") AS inputs(value))"
	}
	return out, nil
}

func reductionSQL(name, kind string) (string, error) {
	return reductionColumnSQL(name, kind, "value")
}

// column is always an internal SQL alias supplied by the compiler.
func reductionColumnSQL(name, kind, column string) (string, error) {
	if (name == "MAX" || name == "MIN") && (kind == "date" || kind == "datetime") {
		return name + "(" + column + ")", nil
	}
	switch name {
	case "COUNT":
		return "count(" + column + ")::numeric", nil
	case "COUNTBLANK":
		return "(count(*) - count(" + column + "))::numeric", nil
	case "COUNT_DISTINCT":
		if kind == "text" {
			return "count(DISTINCT " + column + ` COLLATE "C")::numeric`, nil
		}
		return "count(DISTINCT " + column + ")::numeric", nil
	case "SUM":
		return "COALESCE(sum(" + column + "::numeric),0)", nil
	case "MAX":
		return "max(" + column + "::numeric)", nil
	case "MIN":
		return "min(" + column + "::numeric)", nil
	case "AVG":
		// PostgreSQL division chooses its own scale. Truncate at one extra
		// decimal place before rounding once, including exact negative ties.
		digits := expressions.DivisionScale + 1
		return fmt.Sprintf("round(div(sum(%s::numeric) * 1e%d, NULLIF(count(%s),0)) * 1e-%d, %d)", column, digits, column, digits, expressions.DivisionScale), nil
	default:
		return "", records.ErrInvalid
	}
}
