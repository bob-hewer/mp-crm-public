package expressions

import (
	"regexp"
	"strings"

	"mpcrm/internal/core/records"
)

// Formula represents a field, numeric calculation or call. Binary nodes use Left
// and Right. Leaves contain exactly one path or an exact base-ten literal.
type Formula struct {
	Op                    string
	Left, Right           *Formula
	Field, Source, Number string
	Name                  string
	Args                  []*Formula
}

// Calls can fan out, so bound leaves separately from nodes. Each input
// contributes at most 1000 fractional digits. Only multiplication can add
// scales, so the worst product stays below PostgreSQL numeric's scale limit.
const (
	maxFormulaNodes  = 31
	maxFormulaLeaves = 16
)

var formulaToken = regexp.MustCompile(`^(?:\{` + pathToken + `\}|\[` + pathToken + `\]|` + pathToken + `(?:_[a-zA-Z]+)*|[0-9]+(?:\.[0-9]+)?|[-+()*,])`)

type formulaParser struct {
	rest, token   string
	editor        bool
	count, leaves int
}

// ParseFormula parses a standalone expression or a single template tag.
// Mixed text is handled by the template consumer, never coerced to a number.
func ParseFormula(text string) (*Formula, error) {
	var nodes int
	return parseFormulaText(text, &nodes)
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
	return parseFormulaText(text, nodes)
}

func parseFormulaText(text string, nodes *int) (*Formula, error) {
	if len(text) > maxFilterBytes {
		return nil, records.ErrInvalid
	}
	if inner, ok := strings.CutPrefix(text, "{{"); ok {
		var closed bool
		text, closed = strings.CutSuffix(inner, "}}")
		if !closed {
			return nil, records.ErrInvalid
		}
	}
	return parseBody(text, nodes, false)
}

func parseBody(text string, nodes *int, editor bool) (*Formula, error) {
	p := formulaParser{rest: text, editor: editor}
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
	depth := max(formulaDepth(f.Left), formulaDepth(f.Right))
	for _, arg := range f.Args {
		depth = max(depth, formulaDepth(arg))
	}
	return 1 + depth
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
		p.leaves++
		right, err := p.parse(3, depth+1)
		if err != nil {
			return nil, err
		}
		return &Formula{Op: "-", Left: &Formula{Op: "number", Number: "0"}, Right: right}, nil
	}
	p.count++
	if p.token == "(" {
		call := &Formula{Op: "call", Name: strings.ToUpper(token)}
		p.advance()
		for {
			arg, err := p.parse(1, depth+1)
			if err != nil {
				return nil, err
			}
			call.Args = append(call.Args, arg)
			if p.token != "," {
				break
			}
			p.advance()
		}
		if p.token != ")" {
			return nil, records.ErrInvalid
		}
		p.advance()
		if err := ValidateCall(call.Name, call.Args); err != nil {
			return nil, err
		}
		return call, nil
	}
	p.leaves++
	if p.leaves > maxFormulaLeaves {
		return nil, records.ErrInvalid
	}
	// Tags are consumed as a single token, so a tag cannot name a function.
	if _, ok := records.QueryScalar("decimal", token); ok {
		return &Formula{Op: "number", Number: token}, nil
	}
	if strings.HasPrefix(token, "{") || !p.editor && strings.HasPrefix(token, "[") {
		token = token[1 : len(token)-1]
	} else if p.editor {
		return nil, records.ErrInvalid
	}
	if path, ok := strings.CutPrefix(token, "$source."); ok && validPath(path) {
		return &Formula{Op: "source", Source: path}, nil
	}
	if validPath(token) {
		return &Formula{Op: "field", Field: token}, nil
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

// ResultKind checks a parsed formula using only the kinds of its referenced
// fields. A direct reference retains its native type, even inside {{ ... }}.
// Numeric promotion happens at arithmetic and function boundaries.
func (f *Formula) ResultKind(kindOf func(path string) (string, error)) (string, error) {
	if f == nil {
		return "", records.ErrInvalid
	}
	switch f.Op {
	case "field", "source":
		if kindOf == nil {
			return "", records.ErrInvalid
		}
		path := f.Field
		if f.Op == "source" {
			path = "$source." + f.Source
		}
		kind, err := kindOf(path)
		if err != nil {
			return "", err
		}
		if kind == "" {
			return "", records.ErrInvalid
		}
		return kind, nil
	case "number":
		return "decimal", nil
	case "+", "-", "*":
		for _, operand := range []*Formula{f.Left, f.Right} {
			kind, err := operand.ResultKind(kindOf)
			if err != nil {
				return "", err
			}
			if !numericKind(kind) {
				return "", records.ErrInvalid
			}
		}
		return "decimal", nil
	case "call":
		kinds := make([]string, len(f.Args))
		for i, arg := range f.Args {
			kind, err := arg.ResultKind(kindOf)
			if err != nil {
				return "", err
			}
			kinds[i] = kind
		}
		if err := ValidateCall(f.Name, f.Args); err != nil {
			return "", err
		}
		if f.Name == "ROUND" && len(kinds) == 2 {
			kinds[1] = "integer"
		}
		if err := ValidateArguments(f.Name, kinds); err != nil {
			return "", err
		}
		return "decimal", nil
	default:
		return "", records.ErrInvalid
	}
}
