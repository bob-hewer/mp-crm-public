package postgres

import (
	"encoding/json"
	"fmt"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Keep each role's row and attribute grants paired, exactly as for projection.
// An own-only field on a globally readable row still needs a row predicate.
func (t *recordTx) queryVisibility(object string, a metadata.Attribute, args *[]any) (string, error) {
	return t.visibleAt(object, a, "", args)
}
func (t *recordTx) visibleAt(object string, a metadata.Attribute, scope string, args *[]any) (string, error) {
	use := t.cat.AttributeUse(object, a.Key)
	if !use.Visible || !use.Filterable || !records.ReadableField(t.cat, t.actor, object, a.Field) {
		return "", records.ErrInvalid
	}
	d := t.decisions[object]
	if d.PermitsValue("read", metadata.ScopeAll, a.Field, a.Key) {
		return "TRUE", nil
	}
	var masks []string
	for _, mask := range []metadata.RowScopes{metadata.ScopeAll | metadata.ScopeOwn, metadata.ScopeAll | metadata.ScopeGroup, metadata.AnyScope} {
		if d.PermitsValue("read", mask, a.Field, a.Key) {
			masks = append(masks, fmt.Sprint(mask))
		}
	}
	if len(masks) == 0 {
		return "", records.ErrInvalid
	}
	if scope == "" {
		scope = t.scopeExpr(object, d, d.RequiredScopes("read"), args)
	}
	return scope + " IN (" + strings.Join(masks, ",") + ")", nil
}

func (t *recordTx) queryFilter(object string, raw json.RawMessage, text string, plan *selection) (string, error) {
	root, err := expressions.Parse(raw, text)
	if err != nil {
		return "", err
	}
	if root == nil && plan.source != nil {
		return "", records.ErrInvalid
	}
	if root == nil {
		return "TRUE", nil
	}
	compiler := filterCompiler{tx: t, object: object, plan: plan, args: &plan.args, joins: make(map[string]pathSource)}
	stmt, err := compiler.node(root)
	if err == nil && plan.source != nil && compiler.inputs == nil {
		return "", records.ErrInvalid
	}
	return stmt, err
}

const maxQueryJoins = 8

type filterCompiler struct {
	tx          *recordTx
	object      string
	plan        *selection
	args        *[]any
	joins       map[string]pathSource
	memberJoins int
	inputs      *queryInputs
}

type pathSource struct{ alias, scope, guard string }
type operand struct{ sql, guard, kind string }

func (c *filterCompiler) resolve(key string) (operand, error) {
	t := c.tx
	path, err := expressions.ResolvePath(t.cat, c.object, key)
	if err != nil {
		return operand{}, err
	}
	source, guard, err := c.bindPath(path)
	if err != nil {
		return operand{}, err
	}
	return operand{source.alias + "." + attr(path.Attribute.Key), guard, path.Attribute.Kind}, nil
}

func (c *filterCompiler) bindPath(path expressions.Path) (pathSource, string, error) {
	t := c.tx
	source := pathSource{alias: "o", guard: "TRUE"}
	var err error
	for _, step := range path.Steps {
		source, err = c.join(source, step)
		if err != nil {
			return pathSource{}, "", err
		}
	}
	a := path.Attribute
	visible, err := t.visibleAt(path.Object, a, source.scope, c.args)
	if err != nil {
		return pathSource{}, "", err
	}
	guard := visible
	if source.alias != "o" {
		guard = "(" + source.guard + " AND (" + source.alias + ".id IS NULL OR " + visible + "))"
	}
	return source, guard, nil
}

// A left join keeps rows with an empty link. A nonempty link whose target
// failed the authorization predicate is unavailable, even under NOT/isNull.
func (c *filterCompiler) join(parent pathSource, step expressions.Step) (pathSource, error) {
	t := c.tx
	fk := parent.alias + "." + attr(step.Link.Key)
	if j, ok := c.joins[fk]; ok {
		return j, nil
	}
	if len(c.joins)+c.memberJoins >= maxQueryJoins {
		return pathSource{}, records.ErrInvalid
	}
	visible, err := t.visibleAt(step.Object, step.Link, parent.scope, c.args)
	if err != nil {
		return pathSource{}, err
	}
	if err = t.allow(step.Target, "read"); err != nil {
		return pathSource{}, err
	}
	d := t.decisions[step.Target]
	mask := t.scopeExpr(step.Target, d, d.RequiredScopes("read"), c.args)
	alias := fmt.Sprintf("path%d", len(c.joins))
	target := "SELECT o.*, " + mask + " AS query_scope FROM " + objectTable(step.Target) + " o JOIN " + accountIdentities + " i ON i.id=o.id AND i.object_key=" + addArg(c.args, step.Target) + " LEFT JOIN " + lifecycle + " l ON l.id=o.id WHERE " + activeClause(step.Target) + fmt.Sprintf(" AND (%s & %d) <> 0", mask, d.Scopes("read"))
	c.plan.tables += " LEFT JOIN (" + target + ") " + alias + " ON " + alias + ".id=" + fk
	guard := "(" + parent.guard + " AND (" + parent.alias + ".id IS NULL OR (" + visible + " AND (" + fk + " IS NULL OR " + alias + ".id IS NOT NULL))))"
	source := pathSource{alias, alias + ".query_scope", guard}
	c.joins[fk] = source
	return source, nil
}

func (c *filterCompiler) node(n *expressions.Node) (string, error) {
	if len(n.Args) > 0 {
		parts := make([]string, 0, len(n.Args))
		for _, child := range n.Args {
			stmt, err := c.node(child)
			if err != nil {
				return "", err
			}
			parts = append(parts, stmt)
		}
		if n.Op == "not" {
			return "(NOT " + parts[0] + ")", nil
		}
		return "(" + strings.Join(parts, " "+strings.ToUpper(n.Op)+" ") + ")", nil
	}
	if n.LeftExpr != nil || n.RightExpr != nil {
		return c.numericComparison(n)
	}
	if stmt, handled, err := c.collection(n); handled || err != nil {
		return stmt, err
	}
	left, err := c.resolve(n.Field)
	if err != nil {
		return "", err
	}
	if n.Op == "isNull" {
		if err := expressions.Validate(n.Op, left.kind, ""); err != nil {
			return "", err
		}
		return guarded(left.guard, left.sql+" IS NULL"), nil
	}
	var right operand
	if n.Reference != "" || n.Source != "" {
		if n.Source != "" {
			right, err = c.source(n.Source)
		} else {
			right, err = c.resolve(n.Reference)
		}
		if err != nil {
			return "", err
		}
		if err = expressions.Validate(n.Op, left.kind, right.kind); err != nil {
			return "", err
		}
	} else {
		v, err := expressions.Literal(n.Op, left.kind, n.Value)
		if err != nil {
			return "", err
		}
		right = operand{addArg(c.args, v), "TRUE", left.kind}
		switch left.kind {
		case "date":
			right.sql += "::text::date"
		case "datetime":
			right.sql += "::text::timestamptz"
		case "decimal":
			right.sql += "::text::numeric"
		case "uuid":
			right.sql += "::text::uuid"
		}
	}
	return guarded(combineGuards(left.guard, right.guard), comparisonSQL(n.Op, left, right)), nil
}

func combineGuards(a, b string) string {
	if a == "TRUE" {
		return b
	}
	if b == "TRUE" || a == b {
		return a
	}
	return "(" + a + " AND " + b + ")"
}

func guarded(guard, pred string) string {
	if guard == "TRUE" {
		return "(" + pred + ")"
	}
	return "(CASE WHEN " + guard + " THEN " + pred + " END)"
}

// PostgreSQL's built-in UTF-8 simple case mapping is independent of the
// installation locale. It agrees with the in-memory evaluator for Cyrillic.
func lowerQueryText(column string) string {
	return "lower((" + column + ")::text COLLATE pg_catalog.pg_c_utf8)"
}

func comparisonSQL(op string, left, right operand) string {
	a, b := left.sql, right.sql
	switch op {
	case "contains":
		return "COALESCE(strpos(" + lowerQueryText(a) + "," + lowerQueryText(b) + ") > 0,FALSE)"
	case "startsWith":
		return "COALESCE(starts_with(" + lowerQueryText(a) + "," + lowerQueryText(b) + "),FALSE)"
	}
	if left.kind == "text" {
		a += ` COLLATE "C"`
	}
	if op == "eq" {
		return a + " IS NOT DISTINCT FROM " + b
	}
	if op == "ne" {
		return a + " IS DISTINCT FROM " + b
	}
	symbol := map[string]string{"gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[op]
	return "COALESCE(" + a + symbol + b + ",FALSE)"
}
