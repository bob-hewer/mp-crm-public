package postgres

import (
	"fmt"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

// Keep each reduction local to its own input. Joining two child collections
// into the page would multiply rows and change both sums and pagination.
func (c *filterCompiler) numericCall(f *expressions.Formula) (operand, error) {
	if err := expressions.ValidateCall(f.Name, f.Args); err != nil {
		return operand{}, err
	}
	var rows string
	guard := "TRUE"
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
		var v operand
		var err error
		switch arg.Op {
		case "field":
			v, err = c.resolve(arg.Field)
		case "source":
			v, err = c.source(arg.Source)
		default:
			v, err = c.numericOperand(arg)
		}
		if err != nil {
			return operand{}, err
		}
		guard = combineGuards(guard, v.guard)
		kinds[i] = v.kind
		values[i] = "(" + v.sql + ")"
		if v.kind == "integer" || v.kind == "decimal" {
			values[i] += "::numeric"
		}
		if f.Name == "ROUND" && i == 1 {
			kinds[i] = "integer"
		}
	}
	if err := expressions.ValidateArguments(f.Name, kinds); err != nil {
		return operand{}, err
	}
	out := operand{guard: guard, kind: "decimal"}
	switch f.Name {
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
	switch name {
	case "COUNT":
		return "count(value)::numeric", nil
	case "COUNTBLANK":
		return "(count(*) - count(value))::numeric", nil
	case "COUNT_DISTINCT":
		if kind == "text" {
			return `count(DISTINCT value COLLATE "C")::numeric`, nil
		}
		return "count(DISTINCT value)::numeric", nil
	case "SUM":
		return "COALESCE(sum(value::numeric),0)", nil
	case "MAX":
		return "max(value::numeric)", nil
	case "MIN":
		return "min(value::numeric)", nil
	case "AVG":
		// PostgreSQL division chooses its own scale. Truncate at one extra
		// decimal place before rounding once, including exact negative ties.
		digits := expressions.DivisionScale + 1
		return fmt.Sprintf("round(div(sum(value::numeric) * 1e%d, NULLIF(count(value),0)) * 1e-%d, %d)", digits, digits, expressions.DivisionScale), nil
	default:
		return "", records.ErrInvalid
	}
}
