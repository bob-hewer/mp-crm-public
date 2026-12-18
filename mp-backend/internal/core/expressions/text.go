package expressions

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// Generate the same input tree as a JSON client. Literals are JSON tokens,
// including strings with escapes and numbers with their original precision.

var filterToken = regexp.MustCompile(`^(?:\$context\.[a-z][a-zA-Z]*|` + formula.PathToken + `|"(?:[^"\\]|\\.)*"|-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|==|!=|<=|>=|[=()<>\[\],])`)

var textOperators = map[string]string{
	"==": "eq", "=": "eq", "!=": "ne", ">": "gt", ">=": "gte", "<": "lt", "<=": "lte",
	"contains": "contains", "startswith": "startsWith", "endswith": "endsWith", "has": "has",
	"oneof": "oneOf", "notoneof": "notOneOf", "notcontains": "notContains",
}

type filterText struct{ rest, token string }

func (p *filterText) advance() {
	p.rest = strings.TrimLeft(p.rest, " \r\n\t")
	p.token = filterToken.FindString(p.rest)
	p.rest = p.rest[len(p.token):]
}

// FilterJSON preserves the input AST when another consumer needs to combine
// a textual selection with server-generated predicates before binding.
func FilterJSON(text string) (json.RawMessage, error) {
	if len(text) > maxFilterBytes {
		return nil, records.ErrInvalid
	}
	root, err := parseFilterText(text)
	if err != nil {
		return nil, err
	}
	return json.Marshal(root)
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
	// Object keys start with an uppercase letter, unlike attribute paths.
	// Keep ordinary text literals JSON-quoted.
	leaf := field[strings.LastIndexByte(field, '.')+1:]
	types := metadata.IsDiscriminatorKey(leaf)
	v, err := p.operand(types)
	if err != nil {
		return nil, err
	}
	return map[string]any{"op": op, "field": field, "value": v}, nil
}

func (p *filterText) operand(types bool) (any, error) {
	literal := func(token string) (any, error) {
		if types && metadata.ValidObjectKey(token) {
			return token, nil
		}
		return jsonutil.ParseValue([]byte(token))
	}
	if p.take("[") {
		list := []any{}
		if p.take("]") {
			return list, nil
		}
		for {
			item, err := literal(p.token)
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
	if key, ok := strings.CutPrefix(token, "$context."); ok {
		return map[string]any{"context": key}, nil
	}
	if source, ok := strings.CutPrefix(token, "$source."); ok {
		return map[string]any{"source": source}, nil
	}
	if token != "true" && token != "false" && token != "null" && validPath(token) {
		return map[string]any{"field": token}, nil
	}
	return literal(token)
}
