package expressions

import (
	"errors"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/records"
)

type Formula = formula.Formula

type Function = formula.Function

const DivisionScale = formula.DivisionScale

// Record callers expose one invalid-command error. Preserve failures from
// the caller's resolver, including permission and infrastructure errors.
func recordError(err error) error {
	if errors.Is(err, formula.ErrInvalid) {
		return records.ErrInvalid
	}
	return err
}

func Functions() []Function { return formula.Functions() }
func ValidateCall(name string, args []*Formula) error {
	return recordError(formula.ValidateCall(name, args))
}
func ValidateArguments(name string, kinds []string) error {
	return recordError(formula.ValidateArguments(name, kinds))
}

func parseFormula(raw any, op string, nodes *int) (*Formula, error) {
	switch op {
	case "eq", "ne", "lt", "lte", "gt", "gte":
	default:
		return nil, records.ErrInvalid
	}
	text, ok := raw.(string)
	if !ok {
		return nil, records.ErrInvalid
	}
	f, err := formula.ParseOperand(text, nodes)
	return f, recordError(err)
}

// NumericOperands lifts the non-formula side of a numeric comparison to the
// same representation for both evaluators. Ordinary conditions return no pair.
func (n *Node) NumericOperands() (left, right *Formula, err error) {
	if n == nil || n.LeftExpr == nil && n.RightExpr == nil {
		return nil, nil, nil
	}
	left, right = n.LeftExpr, n.RightExpr
	if left == nil {
		left = &Formula{Op: "field", Field: n.Field}
	}
	if right == nil {
		switch {
		case n.Reference != "":
			right = &Formula{Op: "field", Field: n.Reference}
		case n.Source != "":
			right = &Formula{Op: "source", Source: n.Source}
		default:
			v, err := Literal(n.Op, "decimal", n.Value)
			if err != nil {
				return nil, nil, err
			}
			right = &Formula{Op: "number", Number: v.(string)}
		}
	}

	return left, right, nil
}
