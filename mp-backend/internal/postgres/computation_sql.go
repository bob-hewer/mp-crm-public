package postgres

import (
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/schema"
)

// computationSQL executes only catalog-bound programs. The caller authorizes
// access to the result. Stored dependencies are read from their columns, so a
// captured lookup never becomes an accidental live lookup inside a formula.
func computationSQL(c *metadata.Catalog, object, key, alias string) (string, string, error) {
	value, fingerprint, err := projectedComputationSQL(c, object, key, alias)
	return value.sql, fingerprint, err
}

// Keep the diagnostic code on the expression itself. A lookup's second
// result is its path fingerprint, even when the value is SQL NULL.
func projectedComputationSQL(c *metadata.Catalog, object, key, alias string) (fieldTerm, string, error) {
	// Projections recover from invalid historical inputs. Validation and
	// materialization below still use the strict PostgreSQL operation.
	compiler := fieldSQL{catalog: c, outer: alias, projection: true}
	calc, ok := c.Computation(object, key)
	if !ok {
		return fieldTerm{}, "", formula.ErrInvalid
	}
	value, fingerprint, err := compiler.computation(object, calc, alias)
	if value.failure != "" {
		value.sql = "(CASE WHEN " + value.failure + " IS NOT NULL THEN NULL ELSE " + value.sql + " END)"
	}
	return value, fingerprint, err
}

func pendingColumn(name string) string {
	return pgx.Identifier{schema.StageName(name)}.Sanitize()
}

func stagedComputationSQL(c *metadata.Catalog, object, key, alias string, staging map[calculationKey]bool) (string, string, error) {
	calc, ok := c.Computation(object, key)
	if !ok {
		return "", "", formula.ErrInvalid
	}
	compiler := fieldSQL{catalog: c, outer: alias, staging: staging}
	value, fingerprint, err := compiler.computation(object, calc, alias)
	return value.sql, fingerprint, err
}

func (compiler *fieldSQL) computation(object string, calc metadata.Computation, alias string) (fieldTerm, string, error) {
	root := calc.Program.Root
	row := pgx.Identifier{alias}.Sanitize()
	// All lookup modes return the path identity. Only snapshots persist it.
	if calc.SettingKind == metadata.LookupCalculation {
		path, err := compiler.catalog.CalculationPath(object, root.Path)
		if err != nil {
			return fieldTerm{}, "", err
		}
		return compiler.scalar(row, path)
	}
	value, err := compiler.result(object, row, calc)
	return value, "NULL::jsonb", err
}

type fieldSQL struct {
	catalog        *metadata.Catalog
	outer          string
	aliases, nodes int
	staging        map[calculationKey]bool
	projection     bool
}

func (c *fieldSQL) alias() string {
	for {
		c.aliases++
		name := fmt.Sprintf("calc%d", c.aliases)
		if name != c.outer {
			return name
		}
	}
}

// Preserve quoting even if the session has nonstandard string settings.
// This expression may be embedded in either a read or a rebuild statement.
var calculationEscape = strings.NewReplacer(`\`, `\\`, `'`, `''`)

type fieldTerm struct {
	sql     string // scalar expression or a one-column SELECT for a collection
	kind    string
	failure string // optional SQL expression returning a warning code or NULL on success
}

// Keep the first failing operand in evaluation order. A literal NULL
// means success, including the unselected side of a conditional.
func firstFailure(predicates []string) string {
	var parts []string
	for _, predicate := range predicates {
		if predicate != "" {
			parts = append(parts, predicate)
		}
	}
	if len(parts) == 0 {
		return ""
	}
	if len(parts) == 1 {
		return parts[0]
	}
	return "COALESCE(" + strings.Join(parts, ",") + ")"
}

// Normalize each arithmetic result at its field boundary, including inlined
// virtual programs. A direct reference retains the source field's scale.
func (c *fieldSQL) result(object, row string, calc metadata.Computation) (fieldTerm, error) {
	filter, err := expressions.RollupPredicate(c.catalog, calc.Filter)
	if err != nil {
		return fieldTerm{}, err
	}
	root := calc.Program.Root
	value, err := c.compile(object, row, root, filter)
	if value.kind == "decimal" && root.Op != "field" {
		value.sql = "trim_scale(" + value.sql + ")"
	}
	return value, err
}

func (c *fieldSQL) compile(object, row string, n *formula.Instruction, filter *expressions.Predicate) (fieldTerm, error) {
	// Acyclic virtual definitions can still expand exponentially when a
	// dependency is referenced several times at every level.
	c.nodes++
	if c.nodes > metadata.MaxExpandedNodes {
		return fieldTerm{}, fmt.Errorf("expanded computation too large: %w", formula.ErrInvalid)
	}
	switch n.Op {
	case "numerator":
		term, kind := "reserved.number", "integer"
		if n.Path == formula.NumberTextInput {
			term, kind = "lpad(reserved.number::text,greatest(char_length(reserved.number::text),E'"+calculationEscape.Replace(n.Value)+"'::int),'0')", "text"
		}
		return fieldTerm{sql: "(SELECT " + term + " FROM " + recordNumbers + " reserved WHERE reserved.record_id=" + row + ".id AND reserved.field_key=E'" + calculationEscape.Replace(n.Name) + "')", kind: kind}, nil
	case "number":
		return fieldTerm{sql: "E'" + calculationEscape.Replace(n.Value) + "'::numeric", kind: "decimal"}, nil
	case "text":
		return fieldTerm{sql: "E'" + calculationEscape.Replace(n.Value) + "'::text", kind: "text"}, nil
	case "field":
		path, err := c.catalog.CalculationPath(object, n.Path)
		if err != nil {
			return fieldTerm{}, err
		}
		if strings.HasSuffix(path.Kind, "[]") {
			return c.collection(row, path, filter)
		}
		value, _, err := c.scalar(row, path)
		return value, err
	}
	values := make([]string, len(n.Args))
	failures := make([]string, len(n.Args))
	kinds := make([]string, len(n.Args))
	for i, arg := range n.Args {
		v, err := c.compile(object, row, arg, filter)
		if err != nil {
			return fieldTerm{}, err
		}
		values[i], kinds[i], failures[i] = v.sql, v.kind, v.failure
		if n.Op == "template" {
			values[i] = templateText(v)
		} else if v.kind == "integer" {
			values[i] = "(" + v.sql + ")::numeric"
		}
	}
	var sql string
	kind := "decimal"
	switch n.Op {
	case "template":
		return fieldTerm{sql: "(" + strings.Join(values, " || ") + ")", kind: "text", failure: firstFailure(failures)}, nil
	case "concat":
		// In contrast to direct template insertions, text addition retains NULL.
		return fieldTerm{sql: "(" + values[0] + " || " + values[1] + ")", kind: "text", failure: firstFailure(failures)}, nil
	case "+", "-", "*", "/", "eq", "ne", "lt", "lte", "gt", "gte":
		if c.projection && n.Op == "/" {
			// A denominator may itself contain a virtual program. Keep its
			// value safe while evaluating the enclosing diagnostic code.
			failures = append(failures, "(CASE WHEN COALESCE("+values[1]+",0)=0 THEN 'calculation_division_by_zero' END)")
			values[1] = "COALESCE(NULLIF(" + values[1] + ",0),1)"
		}
		sql, kind = binaryFormulaSQL(n.Op, values[0], values[1], c.projection)
	case "call":
		if n.Name == "ROUND" && len(kinds) == 2 {
			kinds[1] = "integer"
		}
		var err error
		kind, err = formula.CallResult(n.Name, kinds)
		if err != nil {
			return fieldTerm{}, err
		}
		switch n.Name {
		case "IF":
			sql = chooseSQL(values[0], values[1], values[2])
			if failures[1] != "" || failures[2] != "" {
				for i := 1; i <= 2; i++ {
					if failures[i] == "" {
						failures[i] = "NULL::text"
					}
				}
				failures = []string{failures[0], chooseSQL(values[0], failures[1], failures[2])}
			}
		case "JOIN", "FIRST", "LAST":
			sql = orderedArraySQL(n.Name, values[0], kinds[0], values)
		case "AND", "OR":
			sql = logicalCallSQL(n.Name, values)
			// Stop at the first decisive operand, just like logicalCallSQL.
			decisive := "FALSE"
			if n.Name == "OR" {
				decisive = "TRUE"
			}
			reason := failures[len(failures)-1]
			for i := len(failures) - 2; i >= 0; i-- {
				if reason != "" {
					reason = "(CASE WHEN (" + values[i] + ") IS NOT " + decisive + " THEN " + reason + " END)"
				}
				reason = firstFailure([]string{failures[i], reason})
			}
			failures = []string{reason}
		case "DURATION":
			sql = durationCallSQL(values)
		case "TODAY":
			sql = "(transaction_timestamp() AT TIME ZONE 'UTC')::date"
		case "NOW":
			sql = "transaction_timestamp()"
		case "DATE_DIFF":
			sql = dateDiffCallSQL(values, kinds)
		case "DATE_ADD", "DATE_SUBTRACT":
			sql = dateArithmeticCallSQL(n.Name, values, kinds[0])
		case "POWER", "MOD":
			sql = numericCallSQL(n.Name, values, c.projection)
		case "CONCAT":
			parts := make([]string, len(values))
			for i, v := range values {
				parts[i] = templateText(fieldTerm{sql: v, kind: kinds[i]})
			}
			sql = "(" + strings.Join(parts, " || ") + ")"
		case "LEFT", "RIGHT", "SUBSTRING":
			sql = sliceTextSQL(n.Name, values)
		case "IS_EMPTY":
			sql = "((" + values[0] + ") IS NULL)"
			if kinds[0] == "text" {
				sql = "(" + sql + " OR (" + values[0] + ") = '')"
			}
		case "CONTAINS":
			sql = "(strpos(" + values[0] + "," + values[1] + ") > 0)"
		case "REPLACE":
			sql = "replace(" + strings.Join(values, ",") + ")"
		case "TRIM":
			sql = "btrim(" + values[0] + ", chr(32)||chr(9)||chr(10)||chr(13)||chr(11)||chr(12))"
		case "LENGTH":
			sql = "char_length(" + values[0] + ")"
		case "IS_NULL":
			sql = "((" + values[0] + ") IS NULL)"
		case "NOT":
			sql = "(NOT (" + values[0] + "))"
		case "CEIL", "FLOOR":
			sql = strings.ToLower(n.Name) + "(" + values[0] + ")"
		case "SAME_CURRENCY":
			sql = sameCurrencySQL(values[0], values[1])
		case "ABS":
			sql = "abs(" + values[0] + ")"
		case "ROUND":
			places := "0"
			if len(values) > 1 {
				places = "(" + values[1] + ")::integer"
			}
			sql = "round(" + values[0] + "," + places + ")"
		default:
			reduction, err := reductionSQL(n.Name, strings.TrimSuffix(kinds[0], "[]"))
			if err != nil {
				return fieldTerm{}, err
			}
			rows := values[0]
			if !strings.HasSuffix(kinds[0], "[]") {
				rows = "VALUES (" + strings.Join(values, "),(") + ")"
			}
			sql = "(SELECT " + reduction + " FROM (" + rows + ") AS inputs(value))"
		}
	default:
		return fieldTerm{}, formula.ErrInvalid
	}
	// NaN is private to decimal_product's recovery path. Never pass it
	// into a parent comparison, aggregate or cast.
	if c.projection && (n.Op == "*" || n.Name == "POWER") {
		failures = append(failures, "(CASE WHEN "+sql+"='NaN'::numeric THEN 'calculation_overflow' END)")
		sql = "NULLIF(" + sql + ",'NaN'::numeric)"
	}
	return fieldTerm{sql: sql, kind: kind, failure: firstFailure(failures)}, nil
}

func templateText(v fieldTerm) string {
	sql := v.sql
	switch v.kind {
	case "decimal":
		sql = "trim_scale(" + sql + ")"
	case "date":
		sql = "to_char(" + sql + ",'YYYY-MM-DD')"
	case "datetime":
		sql = `rtrim(rtrim(to_char((` + sql + `) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US'),'0'),'.') || 'Z'`
	}
	return "COALESCE((" + sql + ")::text,'')"
}

func calculationTable(object, alias string) string {
	return "(SELECT o.* FROM " + objectTable(object) + " o LEFT JOIN " + lifecycle + " l ON l.id=o.id WHERE " + activeClause(object) + ") " + alias
}

// A scalar subquery over the whole to-one prefix yields SQL NULL when any
// link is absent. In particular a missing link and a linked empty field have
// different fingerprints, even when both result values are NULL.
type fieldPrefix struct {
	row, from, where string
	ids              []string
}

func (p fieldPrefix) selectValue(value string) string {
	if p.from == "" {
		return value
	}
	return "(SELECT " + value + " FROM " + p.from + " WHERE " + p.where + ")"
}

func (c *fieldSQL) prefix(row string, steps []metadata.PathStep) fieldPrefix {
	p := fieldPrefix{row: row}
	for _, step := range steps {
		target := c.alias()
		table := calculationTable(step.Target, target)
		condition := target + ".id=" + p.row + "." + attr(step.Link.Key)
		if b, _ := c.catalog.RelationBinding(step.Object, step.Link.Field); b.Reversed {
			condition = target + "." + attr(b.OwnerField+"Id") + "=" + p.row + ".id"
		}
		if p.from == "" {
			p.from, p.where = table, condition
		} else {
			p.from += " JOIN " + table + " ON " + condition
		}
		p.row = target
		p.ids = append(p.ids, target+".id")
	}
	return p
}

func (c *fieldSQL) scalar(row string, path metadata.FieldPath) (fieldTerm, string, error) {
	if path.Index != nil {
		value, err := c.collection(row, path, nil)
		if err != nil {
			return fieldTerm{}, "", err
		}
		value.sql = indexedValueSQL(value.sql, *path.Index)
		return value, "", nil
	}
	p := c.prefix(row, path.Steps)
	value := fieldTerm{sql: p.row + "." + attr(path.Attribute.Key), kind: path.Kind}
	// An ordinary column can have a formula rule, but readers still see
	// its accepted value. Only a derived attribute expands into SQL.
	if path.Attribute.Storage == "derived" {
		calc, ok := c.catalog.Computation(path.Object, path.Attribute.Field)
		if !ok {
			return fieldTerm{}, "", formula.ErrInvalid
		}
		if calc.Stored && c.staging[calculationKey{path.Object, path.Attribute.Field}] {
			value.sql = p.row + "." + pendingColumn(schema.AttributeColumn(path.Attribute.Field))
		} else if !calc.Stored {
			v, err := c.result(path.Object, p.row, calc)
			if err != nil {
				return fieldTerm{}, "", err
			}
			value = v
		}
	}
	fingerprint := "NULL::jsonb"
	if len(p.ids) > 0 {
		fingerprint = p.selectValue("jsonb_build_array(" + strings.Join(p.ids, ",") + ")")
	}
	value.sql = p.selectValue(value.sql)
	if value.failure != "" {
		value.failure = p.selectValue(value.failure)
	}
	return value, fingerprint, nil
}

func indexedValueSQL(rows string, index int) string {
	return fmt.Sprintf("(SELECT value FROM (%s) AS members(value,ordinal) WHERE ordinal=%d)", rows, int64(index)+1)
}

func (c *fieldSQL) collection(row string, path metadata.FieldPath, filter *expressions.Predicate) (fieldTerm, error) {
	p := c.prefix(row, path.Steps)
	if path.Attribute.Storage != "reference" {
		list := queryList{operand: operand{kind: path.Kind, sql: p.selectValue(p.row + "." + attr(path.Attribute.Field))}}
		sql, err := jsonListRows(list)
		return fieldTerm{sql: sql, kind: path.Kind}, err
	}
	b, ok := c.catalog.RelationBinding(path.Object, path.Attribute.Field)
	if !ok || b.TargetObject == "" {
		return fieldTerm{}, formula.ErrInvalid
	}
	member := c.alias()
	value := fieldTerm{sql: member + ".id"}
	if path.Projection != nil {
		var err error
		value, _, err = c.scalar(member, *path.Projection)
		if err != nil {
			return fieldTerm{}, err
		}
	}
	owner := p.selectValue(p.row + ".id")
	from := calculationTable(b.TargetObject, member)
	position := relationPosition(b, member)
	var where string
	if b.OwnerCardinality == "many" || b.OwnerCardinality == "parents" {
		edge := c.alias()
		position = relationPosition(b, edge)
		source, target := "source_id", "target_id"
		if b.Reversed {
			source, target = target, source
		}
		from += " JOIN " + edgeTable(b.OwnerObject, b.OwnerField) + " " + edge + " ON " + edge + "." + target + "=" + member + ".id"
		where = edge + "." + source + "=" + owner
	} else if b.Reversed {
		where = member + "." + attr(b.OwnerField+"Id") + "=" + owner
	} else {
		return fieldTerm{}, formula.ErrInvalid
	}
	tail := " FROM " + from + " WHERE " + where
	ordinal := "row_number() OVER (ORDER BY " + position + " NULLS FIRST," + member + ".id) AS ordinal"
	memberFailure := func(reason, source string) string {
		return "(SELECT code FROM (SELECT " + reason + " AS code," + ordinal + source + ") AS failures WHERE code IS NOT NULL ORDER BY ordinal LIMIT 1)"
	}
	var filterFailure string
	if filter != nil {
		condition, err := c.rollupCondition(member, filter.Inputs, filter.Tree)
		if err != nil {
			return fieldTerm{}, err
		}
		// Every active member must have a valid predicate. Only matching
		// members need a valid projected value.
		if condition.failure != "" {
			filterFailure = memberFailure(condition.failure, tail)
		}
		tail += " AND (" + condition.sql + ")"
	}

	if value.failure != "" {
		// Rank before checking the selected member. A failed sibling is
		// irrelevant to an indexed path, but still invalidates an aggregate.
		if path.Index != nil {
			rows := "SELECT " + value.failure + "," + ordinal + tail
			value.failure = indexedValueSQL(rows, *path.Index)
		} else {
			value.failure = memberFailure(value.failure, tail)
		}
	}
	if filterFailure != "" {
		value.failure = firstFailure([]string{filterFailure, value.failure})
	}
	value.sql = "SELECT " + value.sql + "," + ordinal + tail
	value.kind = path.Kind
	return value, nil
}
