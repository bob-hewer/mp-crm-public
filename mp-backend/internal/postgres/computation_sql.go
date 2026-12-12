package postgres

import (
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/schema"
)

// computationSQL executes only catalog-bound programs. The caller authorizes
// access to the result. Stored dependencies are read from their columns, so a
// captured lookup never becomes an accidental live lookup inside a formula.
func computationSQL(c *metadata.Catalog, object, key, alias string) (string, string, error) {
	return stagedComputationSQL(c, object, key, alias, nil)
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
	root := calc.Program.Root
	row := pgx.Identifier{alias}.Sanitize()
	// All lookup modes return the path identity. Only snapshots persist it.
	if calc.SettingKind == metadata.LookupCalculation {
		path, err := c.CalculationPath(object, root.Path)
		if err != nil {
			return "", "", err
		}
		return compiler.scalar(row, path)
	}
	value, err := compiler.result(object, row, root)
	return value, "NULL::jsonb", err
}

type fieldSQL struct {
	catalog        *metadata.Catalog
	outer          string
	aliases, nodes int
	staging        map[calculationKey]bool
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
	sql  string // scalar expression or a one-column SELECT for a collection
	kind string
}

// Normalize each arithmetic result at its field boundary, including inlined
// virtual programs. A direct reference retains the source field's scale.
func (c *fieldSQL) result(object, row string, root *formula.Instruction) (string, error) {
	value, err := c.compile(object, row, root)
	if value.kind == "decimal" && root.Op != "field" {
		value.sql = "trim_scale(" + value.sql + ")"
	}
	return value.sql, err
}

func (c *fieldSQL) compile(object, row string, n *formula.Instruction) (fieldTerm, error) {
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
		return fieldTerm{"(SELECT " + term + " FROM " + recordNumbers + " reserved WHERE reserved.record_id=" + row + ".id AND reserved.field_key=E'" + calculationEscape.Replace(n.Name) + "')", kind}, nil
	case "number":
		return fieldTerm{"E'" + calculationEscape.Replace(n.Value) + "'::numeric", "decimal"}, nil
	case "text":
		return fieldTerm{"E'" + calculationEscape.Replace(n.Value) + "'::text", "text"}, nil
	case "field":
		path, err := c.catalog.CalculationPath(object, n.Path)
		if err != nil {
			return fieldTerm{}, err
		}
		var sql string
		if strings.HasSuffix(path.Kind, "[]") {
			sql, err = c.collection(row, path)
		} else {
			sql, _, err = c.scalar(row, path)
		}
		return fieldTerm{sql, path.Kind}, err
	}
	values := make([]string, len(n.Args))
	kinds := make([]string, len(n.Args))
	for i, arg := range n.Args {
		v, err := c.compile(object, row, arg)
		if err != nil {
			return fieldTerm{}, err
		}
		values[i], kinds[i] = v.sql, v.kind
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
		return fieldTerm{"(" + strings.Join(values, " || ") + ")", "text"}, nil
	case "+", "-", "*", "/", "eq", "ne", "lt", "lte", "gt", "gte":
		sql, kind = binaryFormulaSQL(n.Op, values[0], values[1])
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
	return fieldTerm{sql, kind}, nil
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

func (c *fieldSQL) scalar(row string, path metadata.FieldPath) (string, string, error) {
	p := c.prefix(row, path.Steps)
	value := p.row + "." + attr(path.Attribute.Key)
	// An ordinary column can have a formula rule, but readers still see
	// its accepted value. Only a derived attribute expands into SQL.
	if path.Attribute.Storage == "derived" {
		calc, ok := c.catalog.Computation(path.Object, path.Attribute.Field)
		if !ok {
			return "", "", formula.ErrInvalid
		}
		if calc.Stored && c.staging[calculationKey{path.Object, path.Attribute.Field}] {
			value = p.row + "." + pendingColumn(schema.AttributeColumn(path.Attribute.Field))
		} else if !calc.Stored {
			v, err := c.result(path.Object, p.row, calc.Program.Root)
			if err != nil {
				return "", "", err
			}
			value = v
		}
	}
	fingerprint := "NULL::jsonb"
	if len(p.ids) > 0 {
		fingerprint = p.selectValue("jsonb_build_array(" + strings.Join(p.ids, ",") + ")")
	}
	return p.selectValue(value), fingerprint, nil
}

func (c *fieldSQL) collection(row string, path metadata.FieldPath) (string, error) {
	p := c.prefix(row, path.Steps)
	if path.Attribute.Storage != "reference" {
		list := queryList{operand: operand{kind: path.Kind, sql: p.selectValue(p.row + "." + attr(path.Attribute.Field))}}
		return jsonListRows(list)
	}
	b, ok := c.catalog.RelationBinding(path.Object, path.Attribute.Field)
	if !ok || b.TargetObject == "" {
		return "", formula.ErrInvalid
	}
	member := c.alias()
	value := member + ".id"
	if path.Projection != nil {
		var err error
		value, _, err = c.scalar(member, *path.Projection)
		if err != nil {
			return "", err
		}
	}
	owner := p.selectValue(p.row + ".id")
	from := calculationTable(b.TargetObject, member)
	if b.OwnerCardinality == "many" {
		edge := c.alias()
		source, target := "source_id", "target_id"
		if b.Reversed {
			source, target = target, source
		}
		from += " JOIN " + edgeTable(b.OwnerObject, b.OwnerField) + " " + edge + " ON " + edge + "." + target + "=" + member + ".id"
		return "SELECT " + value + " FROM " + from + " WHERE " + edge + "." + source + "=" + owner, nil
	}
	if !b.Reversed {
		return "", formula.ErrInvalid
	}
	return "SELECT " + value + " FROM " + from + " WHERE " + member + "." + attr(b.OwnerField+"Id") + "=" + owner, nil
}
