package formula

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/fieldtypes"
)

// Formula represents a field, numeric calculation or call. Binary nodes use Left
// and Right. Leaves contain exactly one path or an exact base-ten literal.
type Formula struct {
	Op                    string
	Left, Right           *Formula
	Field, Source, Number string
	Text                  string
	Name                  string
	Args                  []*Formula
	location              span
	textBlock             bool
}

// Calls can fan out, so bound leaves separately from nodes. Each input
// contributes at most 1000 fractional digits. Only multiplication can add
// scales, so the worst product stays below PostgreSQL numeric's scale limit.
const (
	maxFormulaNodes  = 31
	maxFormulaLeaves = 16
)

var formulaToken = regexp.MustCompile(`^(?:\{` + PathToken + `\}|\[` + PathToken + `\]|` + PathToken + `(?:_[a-zA-Z]+)*|[0-9]+(?:\.[0-9]+)?|!=|<=|>=|[-+()*,/<>=])`)

type formulaParser struct {
	rest, token   string
	editor        bool
	textBlock     bool
	count, leaves int
	limit         int
}

// ParseFormula parses a standalone expression or a single template tag.
// Mixed text is handled by the template consumer, never coerced to a number.
func ParseFormula(text string) (*Formula, error) {
	var nodes int
	return ParseOperand(text, &nodes)
}

// ParseOperand charges one parsed tree to the enclosing condition's node budget.
func ParseOperand(text string, nodes *int) (*Formula, error) {
	if len(text) > MaxBytes {
		return nil, ErrInvalid
	}
	if inner, ok := strings.CutPrefix(text, "{{"); ok {
		var closed bool
		text, closed = strings.CutSuffix(inner, "}}")
		if !closed {
			return nil, ErrInvalid
		}
	}
	return parseBody(text, nodes, false, 0)
}

func parseBody(text string, nodes *int, editor bool, offset int) (*Formula, error) {
	// Only explicit {{ ... }} blocks opt in to text expressions. Bare
	// templates already use literal quotes and plus signs as punctuation.
	p := formulaParser{rest: text, editor: editor, textBlock: editor && offset > 0, limit: offset + len(text)}
	p.advance()
	root, err := p.parse(0, 1)
	*nodes += p.count
	if err != nil {
		return nil, p.location().issue("token", err)
	}
	if p.token != "" || p.rest != "" || *nodes > MaxNodes || formulaDepth(root) > MaxDepth {
		return nil, p.location().issue("token", ErrInvalid)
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
	if (p.textBlock || p.editor) && strings.HasPrefix(p.rest, `"`) {
		p.token = p.rest[:quotedEnd(p.rest)]
	} else {
		p.token = formulaToken.FindString(p.rest)
	}
	p.rest = p.rest[len(p.token):]
}

// Skip escaped quotes and braces when finding the containing block. The
// token itself is validated as a JSON string when the parser consumes it.
func quotedEnd(s string) int {
	for i := 1; i < len(s); i++ {
		switch s[i] {
		case '\\':
			i++
		case '"':
			return i + 1
		}
	}
	return 0
}

func (p *formulaParser) location() span {
	if !p.editor {
		return span{}
	}
	end := p.limit - len(p.rest)
	if p.token == "" && p.rest != "" {
		_, width := utf8.DecodeRuneInString(p.rest)
		return span{end, end + width}
	}
	return span{end - len(p.token), end}
}

var comparison = map[string]string{"=": "eq", "!=": "ne", ">": "gt", ">=": "gte", "<": "lt", "<=": "lte"}

// Numeric comparisons bind less tightly than sums and products.
// Limit grouping during parsing as well as the final shape of a long chain.
func (p *formulaParser) parse(level, depth int) (*Formula, error) {
	if depth > MaxDepth || p.count >= maxFormulaNodes {
		return nil, ErrInvalid
	}
	if level <= 2 {
		left, err := p.parse(level+1, depth)
		if err != nil {
			return nil, err
		}
		for level == 0 && comparison[p.token] != "" || level == 1 && (p.token == "+" || p.token == "-") || level == 2 && (p.token == "*" || p.token == "/") {
			op, loc := p.token, p.location()
			if level == 0 {
				op = comparison[p.token]
			}
			p.advance()
			p.count++
			right, err := p.parse(level+1, depth)
			if err != nil {
				return nil, err
			}
			left = &Formula{Op: op, Left: left, Right: right, location: loc, textBlock: p.textBlock}
			if level == 0 {
				break
			}
		}
		return left, nil
	}
	token, loc := p.token, p.location()
	p.advance()
	switch token {
	case "(":
		child, err := p.parse(0, depth+1)
		if err != nil {
			return nil, err
		}
		if p.token != ")" {
			return nil, ErrInvalid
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
		return &Formula{Op: "-", location: loc, Left: &Formula{Op: "number", location: loc, Number: "0"}, Right: right}, nil
	}
	p.count++
	if p.token == "(" {
		call := &Formula{Op: "call", location: loc, Name: strings.ToUpper(token)}
		p.advance()
		if p.token == ")" {
			p.advance()
			if err := ValidateCall(call.Name, call.Args); err != nil {
				return nil, loc.issue("call", err)
			}
			return call, nil
		}
		for {
			arg, err := p.parse(0, depth+1)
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
			return nil, ErrInvalid
		}
		p.advance()
		if err := ValidateCall(call.Name, call.Args); err != nil {
			return nil, loc.issue("call", err)
		}
		return call, nil
	}
	p.leaves++
	if p.leaves > maxFormulaLeaves {
		return nil, ErrInvalid
	}
	// Tags are consumed as a single token, so a tag cannot name a function.
	if strings.HasPrefix(token, `"`) {
		value := token
		if p.textBlock {
			if json.Unmarshal([]byte(token), &value) != nil || strings.ContainsRune(value, 0) {
				return nil, loc.issue("token", ErrInvalid)
			}
		}
		return &Formula{Op: "text", location: loc, Text: value}, nil
	}
	if fieldtypes.ValidDecimal(token) {
		return &Formula{Op: "number", location: loc, Number: token}, nil
	}
	if strings.HasPrefix(token, "{") || !p.editor && strings.HasPrefix(token, "[") {
		token = token[1 : len(token)-1]
	} else if p.editor {
		return nil, loc.issue("token", ErrInvalid)
	}
	if path, ok := strings.CutPrefix(token, "$source."); ok && ValidPath(path) {
		return &Formula{Op: "source", location: loc, Source: path}, nil
	}
	if ValidPath(token) {
		return &Formula{Op: "field", location: loc, Field: token}, nil
	}
	return nil, loc.issue("token", ErrInvalid)
}

// ResultKind checks a parsed formula using only the kinds of its referenced
// fields. A direct reference retains its native type, even inside {{ ... }}.
// Numeric promotion happens at arithmetic and function boundaries.
func (f *Formula) ResultKind(kindOf func(path string) (string, error)) (string, error) {
	if f == nil {
		return "", ErrInvalid
	}
	kind, err := f.resultKind(kindOf)
	if err != nil {
		return "", f.location.issue(f.Op, err)
	}
	return kind, nil
}

func (f *Formula) resultKind(kindOf func(path string) (string, error)) (string, error) {
	switch f.Op {
	case "field", "source":
		if kindOf == nil {
			return "", ErrInvalid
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
			return "", ErrInvalid
		}
		return kind, nil
	case "number":
		return "decimal", nil
	case "text", "concat":
		return "text", nil
	case "+", "-", "*", "/", "eq", "ne", "lt", "lte", "gt", "gte":
		for _, operand := range []*Formula{f.Left, f.Right} {
			kind, err := operand.ResultKind(kindOf)
			if err != nil {
				return "", err
			}
			if f.textBlock && f.Op == "+" && operand == f.Left && kind == "text" {
				right, err := f.Right.ResultKind(kindOf)
				if err != nil {
					return "", err
				}
				if right != "text" {
					return "", f.Right.wrongKind(right, "text")
				}
				// This tree is local to the compiler. Freeze the overload
				// before projecting an instruction for either executor.
				f.Op = "concat"
				return "text", nil
			}
			if !NumericKind(kind) {
				return "", operand.wrongKind(kind, "integer", "decimal")
			}
		}
		switch f.Op {
		case "+", "-", "*", "/":
			return "decimal", nil
		}
		return "boolean", nil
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
		fn, _ := signatureFor(f.Name, len(kinds))
		if i := invalidArgument(fn, kinds); i >= 0 {
			arg := f.Args[i]
			spec := fn.Arguments[min(i, len(fn.Arguments)-1)]
			expected := spec.Kinds
			if fn.Name == "IF" && i == 2 || spec.Variadic && i > 0 {
				sameAs := kinds[max(1, fn.ResultArgument)-1]
				expected = []string{sameAs}
				if NumericKind(sameAs) {
					expected = []string{"integer", "decimal"}
				}
			}
			return "", arg.wrongKind(kinds[i], expected...)
		}
		return callResult(fn, kinds), nil
	default:
		return "", ErrInvalid
	}
}
