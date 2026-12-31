package postgres

import (
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

// Cast leaves before arithmetic so even an integer product uses exact numeric.
// Coalesce only arithmetic inputs. A bare field retains null, and the guard
// on the whole comparison keeps hidden values unknown under negation.
func (c *filterCompiler) formulaOperand(f *expressions.Formula, fx bool) (operand, error) {
	var v operand
	var err error
	switch f.Op {
	case "call":
		v, err = c.formulaCall(f)
	case "number":
		return operand{addArg(c.args, f.Number) + "::text::numeric", "TRUE", "decimal"}, nil
	case "field":
		v, err = c.scalarInput(f.Field, false)
	case "source":
		v, err = c.scalarInput(f.Source, true)
	case "+", "-", "*", "/", "eq", "ne", "lt", "lte", "gt", "gte":
		a, err := c.formulaOperand(f.Left, true)
		if err != nil {
			return operand{}, err
		}
		b, err := c.formulaOperand(f.Right, true)
		if err != nil {
			return operand{}, err
		}
		if a.kind != "decimal" || b.kind != "decimal" {
			return operand{}, records.ErrInvalid
		}
		sql, kind := binaryFormulaSQL(f.Op, a.sql, b.sql, false)
		return operand{sql, combineGuards(a.guard, b.guard), kind}, nil
	default:
		return operand{}, records.ErrInvalid
	}
	if err != nil {
		return operand{}, err
	}
	if fx && strings.HasSuffix(v.kind, "[]") {
		return operand{}, records.ErrInvalid
	}
	if fx && v.kind == "integer" {
		v.sql = "(" + v.sql + ")::numeric"
		v.kind = "decimal"
	}
	return v, nil
}
