package postgres

import (
	"fmt"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/records"
)

// Keep each reduction local to its own input. Joining two child collections
// into the page would multiply rows and change both sums and pagination.
func (c *filterCompiler) formulaCall(f *expressions.Formula) (operand, error) {
	if err := expressions.ValidateCall(f.Name, f.Args); err != nil {
		return operand{}, err
	}
	var rows string
	guard := "TRUE"
	choiceGuards := make([]string, len(f.Args))
	kinds := make([]string, len(f.Args))
	values := make([]string, len(f.Args))
	for i, arg := range f.Args {
		if (len(f.Args) == 1 || f.Name == "JOIN" && i == 0) && (arg.Op == "field" || arg.Op == "source") {
			key := arg.Field
			if arg.Op == "source" {
				key = arg.Source
			}
			input, kind, access, err := c.aggregateInput(key, arg.Op == "source")
			if err != nil {
				return operand{}, err
			}
			if input != "" {
				rows, kinds[i], guard = input, kind, access
				continue
			}
		}
		v, err := c.formulaOperand(arg, false)
		if err != nil {
			return operand{}, err
		}
		if f.Name == "IF" || f.Name == "AND" || f.Name == "OR" {
			choiceGuards[i] = v.guard
		} else {
			guard = combineGuards(guard, v.guard)
		}
		kinds[i] = v.kind
		values[i] = "(" + v.sql + ")"
		if v.kind == "integer" || v.kind == "decimal" {
			values[i] += "::numeric"
		}
		if f.Name == "ROUND" && i == 1 {
			kinds[i] = "integer"
		}
	}
	kind, err := expressions.CallResult(f.Name, kinds)
	if err != nil {
		return operand{}, err
	}
	out := operand{guard: guard, kind: kind}
	switch f.Name {
	case "IF":
		// Both branches were bound and authorized, but only the selected branch
		// contributes row visibility. Never evaluate a hidden condition's value.
		out.sql = chooseSQL(values[0], values[1], values[2])
		if choiceGuards[1] == choiceGuards[2] {
			out.guard = combineGuards(choiceGuards[0], choiceGuards[1])
		} else {
			out.guard = guarded(choiceGuards[0], chooseSQL(values[0], choiceGuards[1], choiceGuards[2]))
		}
	case "JOIN", "FIRST", "LAST":
		if rows == "" {
			return operand{}, records.ErrInvalid
		}
		out.sql = orderedArraySQL(f.Name, rows, kinds[0], values)
	case "AND", "OR":
		out.sql = logicalCallSQL(f.Name, values)
		// Ignore an unread operand only after a visible decisive value.
		// A hidden earlier operand must never become a SQL NULL input.
		for i, guard := range choiceGuards {
			if guard == "TRUE" {
				choiceGuards[i] = ""
			} else {
				choiceGuards[i] = "NOT (" + guard + ")"
			}
		}
		if hidden := logicalFailureSQL(f.Name, values, choiceGuards); hidden != "" {
			out.guard = "NOT (" + hidden + ")"
		}
	case "DURATION":
		out.sql = durationCallSQL(values)
	case "TODAY":
		out.sql = "(transaction_timestamp() AT TIME ZONE 'UTC')::date"
	case "NOW":
		out.sql = "transaction_timestamp()"
	case "DATE_DIFF":
		out.sql = dateDiffCallSQL(values, kinds)
	case "DATE_ADD", "DATE_SUBTRACT":
		out.sql = dateArithmeticCallSQL(f.Name, values, kinds[0])
	case "POWER", "MOD":
		out.sql = numericCallSQL(f.Name, values)
	case "CONCAT":
		parts := make([]string, len(values))
		for i, v := range values {
			parts[i] = templateText(fieldTerm{sql: v, kind: kinds[i]})
		}
		out.sql = "(" + strings.Join(parts, " || ") + ")"
	case "LEFT", "RIGHT", "SUBSTRING":
		out.sql = sliceTextSQL(f.Name, values)
	case "IS_EMPTY":
		out.sql = "((" + values[0] + ") IS NULL)"
		if kinds[0] == "text" {
			out.sql = "(" + out.sql + " OR (" + values[0] + ") = '')"
		}
	case "CONTAINS":
		out.sql = "(strpos(" + values[0] + "," + values[1] + ") > 0)"
	case "REPLACE":
		out.sql = "replace(" + strings.Join(values, ",") + ")"
	case "TRIM":
		out.sql = "btrim(" + values[0] + ", chr(32)||chr(9)||chr(10)||chr(13)||chr(11)||chr(12))"
	case "LENGTH":
		out.sql = "char_length(" + values[0] + ")"
	case "IS_NULL":
		out.sql = "((" + values[0] + ") IS NULL)"
	case "NOT":
		out.sql = "(NOT (" + values[0] + "))"
	case "CEIL", "FLOOR":
		out.sql = strings.ToLower(f.Name) + "(" + values[0] + ")"
	case "SAME_CURRENCY":
		out.sql = sameCurrencySQL(values[0], values[1])
	case "ABS":
		out.sql = "abs(" + values[0] + ")"
	case "ROUND":
		places := "0"
		if len(values) > 1 {
			places = "(" + values[1] + ")::integer"
		}
		out.sql = "round(" + values[0] + "," + places + ")"
	default:
		if rows == "" {
			rows = "VALUES (" + strings.Join(values, "),(") + ")"
		}
		expr, err := reductionSQL(f.Name, strings.TrimSuffix(kinds[0], "[]"))
		if err != nil {
			return operand{}, err
		}
		out.sql = "(SELECT " + expr + " FROM (" + rows + ") AS inputs(value))"
	}
	return out, nil
}

func reductionSQL(name, kind string) (string, error) {
	return reductionColumnSQL(name, kind, "value")
}

// column is always an internal SQL alias supplied by the compiler.
func reductionColumnSQL(name, kind, column string) (string, error) {
	if (name == "MAX" || name == "MIN") && (kind == "date" || kind == "datetime") {
		return name + "(" + column + ")", nil
	}
	switch name {
	case "ANY":
		return "COALESCE(bool_or(" + column + "),FALSE)", nil
	case "ALL":
		return "COALESCE(bool_and(" + column + "),TRUE)", nil
	case "COUNT":
		return "count(" + column + ")::numeric", nil
	case "COUNTBLANK":
		return "(count(*) - count(" + column + "))::numeric", nil
	case "COUNT_DISTINCT":
		if kind == "text" {
			return "count(DISTINCT " + column + ` COLLATE "C")::numeric`, nil
		}
		return "count(DISTINCT " + column + ")::numeric", nil
	case "SUM":
		return "COALESCE(sum(" + column + "::numeric),0)", nil
	case "MAX":
		return "max(" + column + "::numeric)", nil
	case "MIN":
		return "min(" + column + "::numeric)", nil
	case "AVG":
		// PostgreSQL division chooses its own scale. Truncate at one extra
		// decimal place before rounding once, including exact negative ties.
		digits := expressions.DivisionScale + 1
		return fmt.Sprintf("round(div(sum(%s::numeric) * 1e%d, NULLIF(count(%s),0)) * 1e-%d, %d)", column, digits, column, digits, expressions.DivisionScale), nil
	default:
		return "", records.ErrInvalid
	}
}

// Clamp before casting to integer to avoid overflow for large counts.
func sliceTextSQL(name string, values []string) string {
	text := values[0]
	length := "char_length(" + text + ")"
	invalid := []string{text + " IS NULL"}
	counts := make([]string, len(values)-1)
	for i, v := range values[1:] {
		invalid = append(invalid, v+" IS NULL", v+" < 0", v+" <> trunc("+v+")")
		counts[i] = "(least(greatest(" + v + ",0)," + length + "))::integer"
	}
	var expr string
	switch name {
	case "LEFT", "RIGHT":
		expr = strings.ToLower(name) + "(" + text + "," + counts[0] + ")"
	case "SUBSTRING":
		// Use a bigint intermediate to avoid overflow at the last position.
		start := "least((" + counts[0] + ")::bigint+1,2147483647)::integer"
		expr = "substring(" + text + "," + start
		if len(counts) == 2 {
			expr += "," + counts[1]
		}
		expr += ")"
	}
	return "(CASE WHEN " + strings.Join(invalid, " OR ") + " THEN NULL ELSE " + expr + " END)"
}

// CASE preserves left-to-right short circuit and SQL three-valued logic.
func logicalCallSQL(name string, values []string) string {
	decisive := "FALSE"
	if name == "OR" {
		decisive = "TRUE"
	}
	result := values[len(values)-1]
	for i := len(values) - 2; i >= 0; i-- {
		v := values[i]
		result = "(CASE WHEN (" + v + ") IS " + decisive + " THEN " + decisive + " ELSE (" + v + " " + name + " " + result + ") END)"
	}
	return result
}

func logicalFailureSQL(name string, values, failures []string) string {
	if anyFailure(failures) == "" {
		return ""
	}
	decisive := "FALSE"
	if name == "OR" {
		decisive = "TRUE"
	}
	result := "FALSE"
	for i := len(values) - 1; i >= 0; i-- {
		failure := failures[i]
		if failure == "" {
			failure = "FALSE"
		}
		result = "(CASE WHEN " + failure + " THEN TRUE WHEN (" + values[i] + ") IS " + decisive + " THEN FALSE ELSE " + result + " END)"
	}
	return result
}

func numericCallSQL(name string, values []string) string {
	a, b := values[0], values[1]
	if name == "MOD" {
		return "mod(" + a + ",NULLIF(" + b + ",0))"
	}
	// PostgreSQL power(numeric,numeric) rounds even small integral powers.
	// Use exact multiplication and halve the exponent on each of at most
	// seven steps. Evaluate both operands once, including nested powers.
	return `(WITH RECURSIVE powers(base, exponent, product) AS (
		SELECT base, exponent::int, 1::numeric
		FROM (VALUES (` + a + `,` + b + `)) inputs(base, exponent)
		WHERE base IS NOT NULL AND exponent BETWEEN 0 AND ` + fmt.Sprint(formula.MaxExponent) + ` AND exponent = trunc(exponent)
		UNION ALL
		SELECT CASE WHEN exponent > 1 THEN base * base END,
		       exponent / 2, CASE WHEN exponent % 2 = 1 THEN product * base ELSE product END
		FROM powers WHERE exponent > 0
	) SELECT product FROM powers WHERE exponent = 0)`
}

// The producer supplies the relation rank or native JSON ordinal. A row
// number over an unordered subquery would depend on the execution plan.
func orderedArraySQL(name, rows, kind string, values []string) string {
	source := " FROM (" + rows + ") AS inputs(value,ordinal)"
	if name == "FIRST" || name == "LAST" {
		order := "ASC"
		if name == "LAST" {
			order = "DESC"
		}
		return "(SELECT value" + source + " ORDER BY ordinal " + order + " LIMIT 1)"
	}
	text := templateText(fieldTerm{sql: "value", kind: strings.TrimSuffix(kind, "[]")})
	sep := values[1]
	return "(CASE WHEN " + sep + " IS NULL THEN NULL ELSE COALESCE((SELECT string_agg(NULLIF(" + text + ",'')," + sep + " ORDER BY ordinal)" + source + "),'') END)"
}
