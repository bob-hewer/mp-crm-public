package transfer

import (
	"encoding/json"
	"maps"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/expressions/formula"
)

// V1 formula settings used a small statement language, independent of the
// Excel-style tags of expression fields. Translate its portable subset to
// authored expressions; the published catalog still binds every field and
// type with the normal compiler. No source text is evaluated during import.
func adaptExpressions(doc map[string]any) error {
	fields := property(doc, "fields")
	for _, field := range slices.Sorted(maps.Keys(fields)) {
		raw, _ := fields[field].(map[string]any)
		fail := func() error {
			var issues entityIssues
			issues.add(stringValue(doc, "key"), field, "legacy_formula")
			return issues
		}
		if raw["type"] == "rollup" || raw["type"] == "lookup" {
			cfg := property(raw, "config")
			calc := property(cfg, "calculation")
			if calc == nil || cfg["materialized"] != nil {
				return fail()
			}
			if filter, has := calc["filter"]; has {
				conditions, list := filter.([]any)
				if raw["type"] != "rollup" || filter != "" && (!list || len(conditions) > 0) {
					return fail()
				}
				delete(calc, "filter")
			}
			// A missing v1 storage mode means a physical result column.
			// A capture requires a source snapshot that sync cannot recover.
			if calc["mode"] != nil && calc["mode"] != "sync" {
				return fail()
			}
			switch raw["storage"] {
			case nil, "column":
				cfg["materialized"] = true
			case "virtual":
				cfg["materialized"] = false
			default:
				return fail()
			}
			delete(raw, "storage")
			continue
		}
		setting := property(raw, "formula")
		if setting["enabled"] != true {
			continue
		}
		source := stringValue(setting, "expression")
		if tagged := property(setting, "expression"); tagged != nil && tagged["version"] == json.Number("2") {
			source = strings.TrimSpace(stringValue(tagged, "source"))
			if strings.HasPrefix(source, "{{") && strings.HasSuffix(source, "}}") {
				source = source[2 : len(source)-2]
			}
		}
		out, ok := convertExpression(source, fields)
		if !ok {
			return fail()
		}
		if tagged := property(setting, "expression"); tagged != nil {
			tagged["source"] = out
		} else {
			setting["expression"] = out
		}
	}
	return nil
}

// V1 bounded programs to 4096 characters and 512 tokens. Inline local names
// only while the generated expression fits the native compiler's byte limit.
var expressionToken = regexp.MustCompile(`^(?:[a-zA-Z_][a-zA-Z_0-9]*(?:\.[a-zA-Z_][a-zA-Z_0-9]*)*|[0-9]+(?:\.[0-9]+)?|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|!=|==|<=|>=|&&|\|\||\?\?|[-+*/(){}.,;=<>?:!])`)

type expressionParser struct {
	tokens    []string
	fields    map[string]any
	reference func(string) (string, bool)
	depth     int
}

func convertExpression(source string, fields map[string]any) (string, bool) {
	return (&expressionParser{fields: fields}).convert(source)
}

func (parser *expressionParser) convert(source string) (string, bool) {
	if utf8.RuneCountInString(source) > 4096 {
		return "", false
	}
	for source = strings.TrimSpace(source); source != ""; {
		token := expressionToken.FindString(source)
		if token == "" || len(parser.tokens) >= 512 {
			return "", false
		}
		parser.tokens = append(parser.tokens, token)
		source = strings.TrimSpace(source[len(token):])
	}
	value, ok := parser.block(map[string]localExpression{})
	if !ok || len(parser.tokens) != 0 || value.code == "" || value.code == "null" || len(value.code)+6 > formula.MaxBytes {
		return "", false
	}
	return "{{ " + value.code + " }}", true
}

type expressionTerm struct {
	code string
	text bool
}
type localExpression struct {
	value   expressionTerm
	mutable bool
}

func (p *expressionParser) peek() string {
	if len(p.tokens) == 0 {
		return ""
	}
	return p.tokens[0]
}
func (p *expressionParser) take(token string) bool {
	if len(p.tokens) == 0 || p.tokens[0] != token {
		return false
	}
	p.tokens = p.tokens[1:]
	return true
}

func (p *expressionParser) block(vars map[string]localExpression) (expressionTerm, bool) {
	p.depth++
	defer func() { p.depth-- }()
	var empty expressionTerm
	if p.depth > 32 {
		return empty, false
	}
	for p.peek() != "" && p.peek() != "}" {
		if p.take(";") {
			continue
		}
		if p.take("if") {
			if !p.take("(") {
				return empty, false
			}
			condition, ok := p.expr(vars, 0)
			if !ok || !p.take(")") || !p.take("{") {
				return empty, false
			}
			positive := maps.Clone(vars)
			yes, ok := p.block(positive)
			if !ok || !p.take("}") {
				return empty, false
			}
			negative := maps.Clone(vars)
			var no expressionTerm
			if p.take("else") {
				if !p.take("{") {
					return empty, false
				}
				if no, ok = p.block(negative); !ok || !p.take("}") {
					return empty, false
				}
			}
			if yes.code != "" || no.code != "" {
				// One arm can fall through to a final return after the conditional.
				if yes.code == "" {
					yes, ok = p.block(positive)
				} else if no.code == "" {
					no, ok = p.block(negative)
				}
				if !ok {
					return empty, false
				}
				return chooseExpression(condition, yes, no)
			}
			for key, local := range vars {
				local.value, ok = chooseExpression(condition, positive[key].value, negative[key].value)
				if !ok {
					return empty, false
				}
				vars[key] = local
			}
			continue
		}
		mutable := p.take("let")
		declare := mutable || p.take("const")
		if declare || len(p.tokens) > 1 && p.tokens[1] == "=" {
			name := p.peek()
			prior, exists := vars[name]
			if name == "" || !validLocal.MatchString(name) || declare == exists || !declare && !prior.mutable || !p.take(name) || !p.take("=") {
				return empty, false
			}
			term, ok := p.expr(vars, 0)
			if !ok || !p.endStatement() {
				return empty, false
			}
			vars[name] = localExpression{term, mutable || prior.mutable}
			continue
		}
		explicit := p.take("return")
		result, ok := p.expr(vars, 0)
		if !ok || !p.endStatement() {
			return empty, false
		}
		for p.take(";") {
		}
		if p.peek() != "" && p.peek() != "}" || !explicit && p.depth != 1 {
			return empty, false
		}
		return result, true
	}
	return empty, true
}

var validLocal = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*$`)

func (p *expressionParser) endStatement() bool {
	return p.peek() == "" || p.peek() == "}" || p.take(";")
}

// Factor the common text prefix of guarded appends. Without this step each
// optional name component would duplicate the entire previous IF expression.
func chooseExpression(condition, yes, no expressionTerm) (expressionTerm, bool) {
	if yes == no {
		return yes, true
	}
	if yes.code == "" || no.code == "" || yes.code == "null" || no.code == "null" {
		return expressionTerm{}, false
	}
	result := expressionTerm{text: yes.text || no.text}
	if result.text {
		if tail, ok := strings.CutPrefix(yes.code, no.code+" + "); ok {
			result.code = no.code + ` + IF(` + condition.code + ", " + tail + `, "")`
		}
	}
	if result.code == "" {
		result.code = "IF(" + condition.code + ", " + yes.code + ", " + no.code + ")"
	}
	return result, len(result.code) <= formula.MaxBytes
}

var oldPrecedence = map[string]int{"??": 1, "||": 2, "&&": 3, "==": 4, "!=": 4, "<": 5, "<=": 5, ">": 5, ">=": 5, ".": 6, "+": 6, "-": 6, "*": 7, "/": 7}

func firstPresent(a, b expressionTerm) expressionTerm {
	if a.code == "null" {
		return b
	}
	if b.code == "null" {
		return a
	}
	return expressionTerm{code: "IF(COUNT(" + a.code + ") > 0, " + a.code + ", " + b.code + ")", text: a.text || b.text}
}

func (p *expressionParser) expr(vars map[string]localExpression, minimum int) (expressionTerm, bool) {
	p.depth++
	defer func() { p.depth-- }()
	var empty expressionTerm
	if p.depth > 32 {
		return empty, false
	}
	left, ok := p.atom(vars)
	if !ok {
		return empty, false
	}
	for oldPrecedence[p.peek()] > minimum {
		op := p.peek()
		p.take(op)
		right, ok := p.expr(vars, oldPrecedence[op])
		if !ok {
			return empty, false
		}
		switch {
		case op == "??":
			left = firstPresent(left, right)
		case op == "&&":
			left = expressionTerm{code: "IF(" + left.code + ", " + right.code + ", 1 = 0)"}
		case op == "||":
			left = expressionTerm{code: "IF(" + left.code + ", 1 = 1, " + right.code + ")"}
		case left.code == "null" || right.code == "null":
			if op != "==" && op != "!=" {
				return empty, false
			}
			if left.code == "null" {
				left = right
			}
			if left.code == "null" {
				return empty, false
			}
			if op == "==" {
				op = "="
			} else {
				op = ">"
			}
			left = expressionTerm{code: "COUNT(" + left.code + ") " + op + " 0"}
		case op == "." || op == "+" && (left.text || right.text):
			left = expressionTerm{code: left.code + " + " + right.code, text: true}
		default:
			if op == "==" {
				op = "="
			}
			left = expressionTerm{code: "(" + left.code + " " + op + " " + right.code + ")"}
		}
		if len(left.code) > formula.MaxBytes {
			return empty, false
		}
	}
	if minimum == 0 && p.take("?") {
		yes, ok := p.expr(vars, 0)
		if !ok || !p.take(":") {
			return empty, false
		}
		no, ok := p.expr(vars, 0)
		if !ok {
			return empty, false
		}
		return chooseExpression(left, yes, no)
	}
	return left, true
}

func (p *expressionParser) atom(vars map[string]localExpression) (expressionTerm, bool) {
	token := p.peek()
	var empty expressionTerm
	if token == "" {
		return empty, false
	}
	p.take(token)
	switch token {
	case "(":
		term, ok := p.expr(vars, 0)
		return term, ok && p.take(")")
	case "-", "+", "!":
		term, ok := p.expr(vars, 7)
		if token == "-" {
			term.code = "-(" + term.code + ")"
		} else if token == "!" {
			term.code = "IF(" + term.code + ", 1 = 0, 1 = 1)"
		}
		return term, ok
	case "null":
		return expressionTerm{code: token}, true
	case "true":
		return expressionTerm{code: "(1 = 1)"}, true
	case "false":
		return expressionTerm{code: "(1 = 0)"}, true
	}
	if token[0] == '\'' || token[0] == '"' {
		var value strings.Builder
		value.WriteByte('"')
		for i := 1; i < len(token)-1; i++ {
			if token[i] == '\\' {
				i++
				if token[i] != '\'' {
					value.WriteByte('\\')
				}
			} else if token[i] == '"' {
				value.WriteByte('\\')
			}
			value.WriteByte(token[i])
		}
		value.WriteByte('"')
		var decoded string
		if json.Unmarshal([]byte(value.String()), &decoded) != nil || strings.ContainsRune(decoded, 0) {
			return empty, false
		}
		return expressionTerm{code: string(entityJSON(decoded)), text: true}, true
	}
	if token[0] >= '0' && token[0] <= '9' {
		return expressionTerm{code: token}, true
	}
	if p.take("(") {
		if !slices.Contains([]string{"min", "max", "round", "abs", "concat", "coalesce"}, token) {
			return empty, false
		}
		var args []string
		var hasText bool
		for {
			arg, ok := p.expr(vars, 0)
			if !ok {
				return empty, false
			}
			args = append(args, arg.code)
			hasText = hasText || arg.text
			if p.take(")") {
				break
			}
			if !p.take(",") {
				return empty, false
			}
		}
		var out expressionTerm
		if token == "coalesce" {
			out = expressionTerm{code: "null"}
			for i := len(args) - 1; i >= 0; i-- {
				out = firstPresent(expressionTerm{code: args[i], text: hasText}, out)
				if len(out.code) > formula.MaxBytes {
					return empty, false
				}
			}
		} else if token == "concat" {
			out = expressionTerm{code: strings.Join(args, " + "), text: true}
		} else {
			out.code = strings.ToUpper(token) + "(" + strings.Join(args, ", ") + ")"
		}
		return out, len(out.code) <= formula.MaxBytes
	}
	if local, ok := vars[token]; ok {
		return local.value, true
	}
	if p.reference != nil {
		path, ok := p.reference(token)
		return expressionTerm{code: "{" + path + "}"}, ok
	}
	if !formula.ValidPath(token) {
		return empty, false
	}
	field := property(p.fields, token)
	typ := stringValue(field, "type")
	return expressionTerm{code: "{" + token + "}", text: typ == "short_text" || typ == "long_text"}, true
}
