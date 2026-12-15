package transfer

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/shopspring/decimal"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/expressions/formula"
)

// The workflow and record-condition languages share the currentRecord.values
// namespace. Restrict the existing statement parser to numeric expressions.
// Nonzero division intentionally adopts the query engine's fixed scale.
func (f *viewFilter) expressionCondition(field, op string, raw any, negated bool) map[string]any {
	source, plain := raw.(string)
	if !plain {
		tag, _ := raw.(map[string]any)
		if !entityKeys(tag, "version", "source") || tag["version"] != json.Number("2") {
			return nil
		}
		source = strings.TrimSpace(stringValue(tag, "source"))
		if strings.HasPrefix(source, "{{") && strings.HasSuffix(source, "}}") {
			source = source[2 : len(source)-2]
		}
	}
	tokens, arithmetic := filterExpressionTokens(source, !plain)
	if len(tokens) == 0 {
		return nil
	}
	if plain && len(tokens) == 1 {
		// In v1 a bare reference also supports non-numeric comparisons.
		if path, ok := strings.CutPrefix(tokens[0], "currentRecord.values."); ok {
			return f.referenceCondition(field, op, f.operandPath(path, ""), negated)
		}
	}
	left, err := expressions.ResolvePath(f.cat, f.object, field)
	if negated || err != nil || !formula.NumericKind(left.Kind) || !plain && left.Kind != "integer" {
		return nil
	}
	var paths []string
	parser := expressionParser{tokens: tokens, reference: func(token string) (string, bool) {
		path, ok := strings.CutPrefix(token, "currentRecord.values.")
		if !ok {
			return "", false
		}
		key := f.operandPath(path, "")
		right, err := expressions.ResolvePath(f.cat, f.object, key)
		if err != nil || !formula.NumericKind(right.Kind) || !plain && right.Kind != "integer" {
			return "", false
		}
		if !slices.Contains(paths, key) {
			paths = append(paths, key)
		}
		return key, true
	}}
	var denominators []string
	parser.division = func(left, right string) string {
		if constant, err := decimal.NewFromString(right); err == nil && !constant.IsZero() {
			return "(" + left + " / " + right + ")"
		}
		// In v1 a zero divisor excluded the row. PostgreSQL may evaluate
		// AND operands in any order, so a separate predicate alone cannot
		// protect the division. IF is lazy in both native executors.
		zeroTest := "(" + right + " + 0)"
		if !slices.Contains(denominators, zeroTest) {
			denominators = append(denominators, zeroTest)
		}
		return "IF(" + zeroTest + " = 0, 0, " + left + " / " + right + ")"
	}
	term, ok := parser.expr(nil, 0)
	if !ok || len(parser.tokens) != 0 {
		return nil
	}
	condition := map[string]any{"field": field, "op": op, "value": map[string]string{"expr": term.code}}

	// V1 unversioned arithmetic propagated NULL. The v2 arithmetic operators
	// consume it as zero, like Go, while ABS alone preserves it. A v1 NULL
	// comparison never matched, even for !=. Guard the inputs inside this
	// leaf so surrounding OR groups keep their original meaning.
	if !plain && arithmetic {
		paths = nil
	}
	if op == "ne" && !slices.Contains(paths, field) {
		paths = append(paths, field)
	}
	if len(denominators) > 0 {
		var args []map[string]any
		for _, denominator := range denominators {
			args = append(args, map[string]any{"op": "ne", "expr": denominator, "value": "0"})
		}
		condition = map[string]any{"op": "and", "args": append(args, condition)}
	}
	return requireInputs(condition, paths...)
}

func (f *viewFilter) referenceCondition(field, op, key string, negated bool) map[string]any {
	if key == "" {
		return nil
	}
	condition := negateCondition(map[string]any{"field": field, "op": op, "value": map[string]string{"field": key}}, negated)
	if op == "notOneOf" {
		// In v1 a blank member prevents a negative match. An empty list
		// matches even a missing scalar. Keep the membership check itself
		// in every branch so inaccessible inputs remain unknown.
		blank := map[string]string{"expr": "COUNTBLANK({" + key + "})", "op": "eq", "value": "0"}
		empty := map[string]string{"expr": "COUNT({" + key + "})", "op": "eq", "value": "0"}
		present := negateCondition(map[string]any{"field": field, "op": "isNull"}, true)
		return map[string]any{"op": "and", "args": []any{condition, blank, map[string]any{"op": "or", "args": []any{empty, present}}}}
	}
	if negated {
		if _, err := expressions.ResolveCollection(f.cat, f.object, field); err == nil {
			return condition
		}
	}
	// V1 comparisons on a missing operand never matched. Native equality
	// matches two nulls, and native negation also matches one null.
	if (op == "ne" || negated) && field != key {
		return requireInputs(condition, key, field)
	}
	if op == "eq" || op == "ne" || negated {
		return requireInputs(condition, key)
	}
	return condition
}

func requireInputs(condition map[string]any, paths ...string) map[string]any {
	if len(paths) == 0 {
		return condition
	}
	args := []map[string]any{}
	for _, key := range paths {
		args = append(args, negateCondition(map[string]any{"op": "isNull", "field": key}, true))
	}
	return map[string]any{"op": "and", "args": append(args, condition)}
}

func filterExpressionTokens(source string, strict bool) ([]string, bool) {
	if utf8.RuneCountInString(source) > 4096 {
		return nil, false
	}
	next := func() string {
		source = strings.TrimSpace(source)
		token := expressionToken.FindString(source)
		source = source[len(token):]
		return token
	}
	var tokens []string
	arithmetic, unary := false, true
	for strings.TrimSpace(source) != "" {
		token := next()
		if token == "ref" {
			if next() != "(" {
				return nil, false
			}
			text := next()
			if len(text) < 2 || (text[0] != '"' && text[0] != '\'') || next() != ")" {
				return nil, false
			}
			token = text[1 : len(text)-1]
			if !strings.HasPrefix(token, "currentRecord.values.") {
				return nil, false
			}
		}
		switch token {
		case "+", "-", "*", "/":
			if strict && token == "/" {
				return nil, false
			}
			arithmetic = true
			if strict && unary && token == "+" {
				// The statement parser drops unary +. Two negations retain
				// v2's numeric coercion for a missing operand.
				tokens = append(tokens, "-")
				token = "-"
			}
			unary = true
		case "(", "abs":
			unary = true
		case ")":
			unary = false
		default:
			unary = false
			if strings.HasPrefix(token, "currentRecord.values.") {
				break
			}
			if token == "" || token[0] < '0' || token[0] > '9' {
				return nil, false
			}
			if strict {
				// V2 validates the exact fraction, so 1.0 is an integer.
				whole, fraction, _ := strings.Cut(token, ".")
				if _, err := strconv.ParseInt(whole, 10, 64); err != nil || strings.Trim(fraction, "0") != "" {
					return nil, false
				}
				token = whole
			}
		}
		tokens = append(tokens, token)
		if len(tokens) > 512 {
			return nil, false
		}
	}
	return tokens, arithmetic
}
