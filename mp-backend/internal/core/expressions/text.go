package expressions

import (
	"regexp"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// Generate the same input tree as a JSON client. Literals are JSON tokens,
// including strings with escapes and numbers with their original precision.
const pathToken = `(?:\$source\.)?[a-zA-Z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)*`

var filterToken = regexp.MustCompile(`^(?:` + pathToken + `|"(?:[^"\\]|\\.)*"|-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|!=|<=|>=|[=()<>\[\],])`)

var textOperators = map[string]string{
	"=": "eq", "!=": "ne", ">": "gt", ">=": "gte", "<": "lt", "<=": "lte",
	"contains": "contains", "startswith": "startsWith", "has": "has",
	"oneof": "oneOf", "notoneof": "notOneOf", "notcontains": "notContains",
}

type filterText struct{ rest, token string }

func (p *filterText) advance() {
	p.rest = strings.TrimLeft(p.rest, " \r\n\t")
	p.token = filterToken.FindString(p.rest)
	p.rest = p.rest[len(p.token):]
}

func parseFilterText(text string) (map[string]any, error) {
	if !utf8.ValidString(text) {
		return nil, records.ErrInvalid
	}
	p := filterText{rest: text}
	p.advance()
	root, err := p.parse(1, 1)
	if err != nil || p.token != "" || p.rest != "" {
		return nil, records.ErrInvalid
	}
	return root, nil
}

func (p *filterText) take(s string) bool {
	if strings.EqualFold(p.token, s) {
		p.advance()
		return true
	}
	return false
}

// Disjunction has lower precedence than conjunction, then unary negation.
// Group repeated operators into one node so depth reflects nested intent.
func (p *filterText) parse(level, depth int) (map[string]any, error) {
	if depth > maxFilterDepth {
		return nil, records.ErrInvalid
	}
	if level <= 2 {
		op := "or"
		if level == 2 {
			op = "and"
		}
		first, err := p.parse(level+1, depth)
		if err != nil {
			return nil, err
		}
		items := []any{first}
		for p.take(op) {
			child, err := p.parse(level+1, depth)
			if err != nil {
				return nil, err
			}
			items = append(items, child)
		}
		if len(items) == 1 {
			return first, nil
		}
		return map[string]any{"op": op, "args": items}, nil
	}
	if p.take("not") {
		child, err := p.parse(3, depth+1)
		if err != nil {
			return nil, err
		}
		return map[string]any{"op": "not", "args": []any{child}}, nil
	}
	if p.take("(") {
		child, err := p.parse(1, depth+1)
		if err != nil || !p.take(")") {
			return nil, records.ErrInvalid
		}
		return child, nil
	}
	field := p.token
	if field == "" {
		return nil, records.ErrInvalid
	}
	p.advance()
	if p.take("isNull") {
		return map[string]any{"op": "isNull", "field": field}, nil
	}
	op := textOperators[strings.ToLower(p.token)]
	if op == "" {
		return nil, records.ErrInvalid
	}
	p.advance()
	v, err := p.operand()
	if err != nil {
		return nil, err
	}
	return map[string]any{"op": op, "field": field, "value": v}, nil
}

func (p *filterText) operand() (any, error) {
	if p.take("[") {
		list := []any{}
		if p.take("]") {
			return list, nil
		}
		for {
			item, err := jsonutil.ParseValue([]byte(p.token))
			if err != nil || item == nil || len(list) >= maxLiteralItems {
				return nil, records.ErrInvalid
			}
			list = append(list, item)
			p.advance()
			if p.take("]") {
				return list, nil
			}
			if !p.take(",") {
				return nil, records.ErrInvalid
			}
		}
	}
	token := p.token
	p.advance()
	if source, ok := strings.CutPrefix(token, "$source."); ok {
		return map[string]any{"source": source}, nil
	}
	if token != "true" && token != "false" && token != "null" && validPath(token) {
		return map[string]any{"field": token}, nil
	}
	return jsonutil.ParseValue([]byte(token))
}
