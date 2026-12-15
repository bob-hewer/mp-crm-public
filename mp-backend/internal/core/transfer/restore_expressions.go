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
		out, ok := convertExpression(setting["expression"], fields)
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
	tokens     []string
	fields     map[string]any
	reference  func(string) (string, bool)
	division   func(left, right string) string
	depth      int
	strictText bool
	present    []string
}

func convertExpression(expression any, fields map[string]any) (string, bool) {
	parser := expressionParser{fields: fields}
	source, plain := expression.(string)
	if !plain {
		tagged, _ := expression.(map[string]any)
		if tagged["version"] != json.Number("2") {
			return "", false
		}
		parser.strictText = true
		source = strings.TrimSpace(stringValue(tagged, "source"))
		if strings.HasPrefix(source, "{{") && strings.HasSuffix(source, "}}") {
			source = source[2 : len(source)-2]
		}
	}
	return parser.convert(source)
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
	value, ok := parser.block(map[string]localExpression{}, "")
	if !ok || len(parser.tokens) != 0 || value.code == "" || value.code == "null" || len(value.code)+6 > formula.MaxBytes {
		return "", false
	}
	return "{{ " + value.code + " }}", true
}

type expressionTerm struct {
	code    string
	text    bool
	nonNull bool
	// A direct null comparison proves the checked value present in one arm.
	// Keep the expanded value so a later reassignment cannot reuse the proof.
	presentWhenTrue, presentWhenFalse string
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

// Assignments update outer locals, but a declaration lives only inside its
// braces, including when the other branch returns and execution continues.
func (p *expressionParser) branch(outer map[string]localExpression, present string) (map[string]localExpression, expressionTerm, bool) {
	if !p.take("{") {
		return nil, expressionTerm{}, false
	}
	vars := maps.Clone(outer)
	result, ok := p.block(vars, present)
	for name := range vars {
		if _, exists := outer[name]; !exists {
			delete(vars, name)
		}
	}
	return vars, result, ok && p.take("}")
}

func (p *expressionParser) block(vars map[string]localExpression, present string) (expressionTerm, bool) {
	p.depth++
	defer func() { p.depth-- }()
	var empty expressionTerm
	if p.depth > 32 {
		return empty, false
	}
	if p.strictText && present != "" {
		p.present = append(p.present, present)
		defer func() { p.present = p.present[:len(p.present)-1] }()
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
			if !ok || !p.take(")") {
				return empty, false
			}
			positive, yes, ok := p.branch(vars, condition.presentWhenTrue)
			if !ok {
				return empty, false
			}
			negative := vars
			var no expressionTerm
			if p.take("else") {
				negative, no, ok = p.branch(vars, condition.presentWhenFalse)
				if !ok {
					return empty, false
				}
			}
			if yes.code != "" || no.code != "" {
				// One arm can fall through to a final return after the conditional.
				if yes.code == "" {
					yes, ok = p.block(positive, condition.presentWhenTrue)
				} else if no.code == "" {
					no, ok = p.block(negative, condition.presentWhenFalse)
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
		// Only the last expression at the end of the source can implicitly
		// return, even after an earlier conditional has split the paths.
		if p.peek() != "" && (p.peek() != "}" || !explicit) {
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
	if yes.code == no.code {
		yes.nonNull = yes.nonNull && no.nonNull
		return yes, true
	}
	if yes.code == "" || no.code == "" || yes.code == "null" || no.code == "null" {
		return expressionTerm{}, false
	}
	result := expressionTerm{text: yes.text || no.text, nonNull: yes.nonNull && no.nonNull}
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
	return expressionTerm{code: "IF(COUNT(" + a.code + ") > 0, " + a.code + ", " + b.code + ")", text: a.text || b.text, nonNull: a.nonNull || b.nonNull}
}

// Only v2 sources treated null as empty during text concatenation. Coerce
// at the operation so null tests and bare returns still see the input.
// Avoid duplicating an already guarded value within the native node budget.
func (p *expressionParser) textOperand(term expressionTerm) string {
	if !p.strictText || term.nonNull {
		return term.code
	}
	return firstPresent(term, expressionTerm{code: `""`, text: true, nonNull: true}).code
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
	if p.strictText && slices.Contains(p.present, left.code) {
		left.nonNull = true
	}
	for oldPrecedence[p.peek()] > minimum {
		op := p.peek()
		p.take(op)
		right, ok := p.expr(vars, oldPrecedence[op])
		if !ok {
			return empty, false
		}
		switch {
		case op == "/" && p.division != nil:
			left = expressionTerm{code: p.division(left.code, right.code)}
		case op == "??":
			left = firstPresent(left, right)
		case op == "&&":
			left = expressionTerm{code: "IF(" + left.code + ", " + right.code + ", 1 = 0)"}
		case op == "||":
			left = expressionTerm{code: "IF(" + left.code + ", 1 = 1, " + right.code + ")"}
		case op == "." || op == "+" && (left.text || right.text):
			if !p.strictText && (left.code == "null" || right.code == "null") {
				return empty, false
			}
			left = expressionTerm{code: p.textOperand(left) + " + " + p.textOperand(right), text: true, nonNull: p.strictText}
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
				left = expressionTerm{code: "COUNT(" + left.code + ") = 0", presentWhenFalse: left.code}
			} else {
				left = expressionTerm{code: "COUNT(" + left.code + ") > 0", presentWhenTrue: left.code}
			}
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
		// The same null checks apply inside a conditional expression as in
		// the corresponding if/else statements.
		outer := len(p.present)
		p.present = append(p.present, left.presentWhenTrue)
		defer func() { p.present = p.present[:outer] }()
		yes, ok := p.expr(vars, 0)
		if !ok || !p.take(":") {
			return empty, false
		}
		p.present[outer] = left.presentWhenFalse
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
			term.presentWhenTrue, term.presentWhenFalse = term.presentWhenFalse, term.presentWhenTrue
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
		return expressionTerm{code: string(entityJSON(decoded)), text: true, nonNull: true}, true
	}
	if token[0] >= '0' && token[0] <= '9' {
		return expressionTerm{code: token}, true
	}
	if p.take("(") {
		if !slices.Contains([]string{"min", "max", "round", "abs", "concat", "coalesce"}, token) {
			return empty, false
		}
		var args []string
		var terms []expressionTerm
		for {
			arg, ok := p.expr(vars, 0)
			if !ok {
				return empty, false
			}
			switch token {
			case "coalesce":
				terms = append(terms, arg)
			case "concat":
				args = append(args, p.textOperand(arg))
			default:
				args = append(args, arg.code)
			}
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
			for i := len(terms) - 1; i >= 0; i-- {
				out = firstPresent(terms[i], out)
				if len(out.code) > formula.MaxBytes {
					return empty, false
				}
			}
		} else if token == "concat" {
			out = expressionTerm{code: strings.Join(args, " + "), text: true, nonNull: p.strictText}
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
