package postgres

import (
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

func (c *filterCompiler) numericComparison(n *expressions.Node) (string, error) {
	a, b, err := n.NumericOperands()
	if err != nil {
		return "", err
	}
	left, err := c.numericOperand(a)
	if err != nil {
		return "", err
	}
	right, err := c.numericOperand(b)
	if err != nil {
		return "", err
	}
	return guarded(combineGuards(left.guard, right.guard), comparisonSQL(n.Op, left, right)), nil
}

// Cast leaves before arithmetic so even an integer product uses exact numeric.
// Coalesce only arithmetic inputs. A bare field retains null, and the guard
// on the whole comparison keeps hidden values unknown under negation.
func (c *filterCompiler) numericOperand(f *expressions.Formula) (operand, error) {
	var v operand
	var err error
	switch f.Op {
	case "call":
		return c.numericCall(f)
	case "number":
		return operand{addArg(c.args, f.Number) + "::text::numeric", "TRUE", "decimal"}, nil
	case "field":
		v, err = c.resolve(f.Field)
	case "source":
		v, err = c.source(f.Source)
	case "+", "-", "*":
		a, err := c.numericOperand(f.Left)
		if err != nil {
			return operand{}, err
		}
		b, err := c.numericOperand(f.Right)
		if err != nil {
			return operand{}, err
		}
		sql := "(COALESCE(" + a.sql + ",0) " + f.Op + " COALESCE(" + b.sql + ",0))"
		return operand{sql, combineGuards(a.guard, b.guard), "decimal"}, nil
	default:
		return operand{}, records.ErrInvalid
	}
	if err != nil {
		return operand{}, err
	}
	if v.kind != "integer" && v.kind != "decimal" {
		return operand{}, records.ErrInvalid
	}
	v.sql = "(" + v.sql + ")::numeric"
	v.kind = "decimal"
	return v, nil
}
