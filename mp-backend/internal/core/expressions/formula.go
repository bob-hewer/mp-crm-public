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
func CallResult(name string, kinds []string) (string, error) {
	kind, err := formula.CallResult(name, kinds)
	return kind, recordError(err)
}

func parseFormula(raw any, op string, nodes *int) (*Formula, error) {
	switch op {
	case "eq", "ne", "lt", "lte", "gt", "gte", "contains", "startsWith", "isNull":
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

// Operands lifts a comparison's field references to the same tree as the
// expression side. Bind literals only once the opposite kind is known.
func (n *Node) Operands() (left, right *Formula) {
	if n == nil {
		return nil, nil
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
		}
	}
	return left, right
}
