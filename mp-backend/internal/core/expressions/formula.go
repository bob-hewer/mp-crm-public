package expressions

import (
	"regexp"
	"strings"

	"mpcrm/internal/core/records"
)

// Formula represents a numeric operand in a condition. Binary nodes use Left
// and Right. Leaves contain exactly one path or an exact base-ten literal.
type Formula struct {
	Op                    string
	Left, Right           *Formula
	Field, Source, Number string
}

// A binary tree of 31 nodes has at most 16 leaves. At the record codec's
// 1000-character decimal limit, a product fits PostgreSQL numeric's scale.
const maxFormulaNodes = 31

var formulaToken = regexp.MustCompile(`^(?:` + pathToken + `|[0-9]+(?:\.[0-9]+)?|[-+()*])`)

type formulaParser struct {
	rest, token string
	count       int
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
	p := formulaParser{rest: text}
	p.advance()
	root, err := p.parse(1, 1)
	*nodes += p.count
	if err != nil || p.token != "" || p.rest != "" || *nodes > maxFilterNodes || formulaDepth(root) > maxFilterDepth {
		return nil, records.ErrInvalid
	}
	return root, nil
}

func formulaDepth(f *Formula) int {
	if f == nil {
		return 0
	}
	return 1 + max(formulaDepth(f.Left), formulaDepth(f.Right))
}

func (p *formulaParser) advance() {
	p.rest = strings.TrimLeft(p.rest, " \r\n\t")
	p.token = formulaToken.FindString(p.rest)
	p.rest = p.rest[len(p.token):]
}

// Addition and subtraction associate to the left. Products bind more tightly.
// Limit grouping during parsing as well as the final shape of a long chain.
func (p *formulaParser) parse(level, depth int) (*Formula, error) {
	if depth > maxFilterDepth || p.count >= maxFormulaNodes {
		return nil, records.ErrInvalid
	}
	if level <= 2 {
		left, err := p.parse(level+1, depth)
		if err != nil {
			return nil, err
		}
		for level == 1 && (p.token == "+" || p.token == "-") || level == 2 && p.token == "*" {
			op := p.token
			p.advance()
			p.count++
			right, err := p.parse(level+1, depth)
			if err != nil {
				return nil, err
			}
			left = &Formula{Op: op, Left: left, Right: right}
		}
		return left, nil
	}
	token := p.token
	p.advance()
	switch token {
	case "(":
		child, err := p.parse(1, depth+1)
		if err != nil || p.token != ")" {
			return nil, records.ErrInvalid
		}
		p.advance()
		return child, nil
	case "-":
		p.count += 2
		right, err := p.parse(3, depth+1)
		if err != nil {
			return nil, err
		}
		return &Formula{Op: "-", Left: &Formula{Op: "number", Number: "0"}, Right: right}, nil
	}
	p.count++
	if path, ok := strings.CutPrefix(token, "$source."); ok && validPath(path) {
		return &Formula{Op: "source", Source: path}, nil
	}
	if validPath(token) {
		return &Formula{Op: "field", Field: token}, nil
	}
	if _, ok := records.QueryScalar("decimal", token); ok {
		return &Formula{Op: "number", Number: token}, nil
	}
	return nil, records.ErrInvalid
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
