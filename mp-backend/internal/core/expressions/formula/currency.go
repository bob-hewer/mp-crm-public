package formula

import "fmt"

var ErrCurrencyMismatch = fmt.Errorf("incompatible currencies: %w", ErrInvalid)

// FixedCurrency propagates only a statically known denomination. Dynamic
// amounts remain decimals, with an explicit SAME_CURRENCY check available
// to formula authors. A same-currency ratio and counts are dimensionless.
func (n *Instruction) FixedCurrency(resolve func(string) string) (string, error) {
	switch n.Op {
	case "field":
		return resolve(n.Path), nil
	case "source":
		return resolve("$source." + n.Path), nil
	}
	independent := n.Op == "template" || n.Name == "COUNTBLANK" || n.Name == "COUNT"
	var code string
	var ratio bool
	for i, arg := range n.Args {
		current, err := arg.FixedCurrency(resolve)
		if err != nil {
			return "", err
		}
		if independent || current == "" {
			continue
		}
		if code != "" && current != code {
			return "", arg.location.issue(arg.Op, ErrCurrencyMismatch)
		}
		if n.Op == "/" && i == 1 {
			ratio = true
		}
		code = current
	}
	switch n.Op {
	case "eq", "ne", "lt", "lte", "gt", "gte":
		return "", nil
	}
	if ratio || n.Name == "COUNT_DISTINCT" || n.Name == "SAME_CURRENCY" {
		return "", nil
	}
	return code, nil
}

// CheckCurrencies validates the numeric operands of an Fx comparison.
func CheckCurrencies(left, right *Formula, resolve func(string) string) error {
	root := &Instruction{Op: "eq", Args: []*Instruction{instruction(left)}}
	if right != nil {
		root.Args = append(root.Args, instruction(right))
	}
	_, err := root.FixedCurrency(resolve)
	return err
}
