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
	permitted, err := t.queryPermits(object, a)
	if err != nil {
		return "", err
	}
	if permitted(metadata.ScopeAll) && (object != "TaskList" || permitted(metadata.ScopeAll|metadata.ScopeListGuest)) {
		return "TRUE", nil
	}
	masks := readableMasks(object, permitted)
	if len(masks) == 0 {
		return "", records.ErrInvalid
	}
	if scope == "" {
		d := t.decisions[object]
		scope = t.scopeExpr(object, d, d.RequiredScopes("read"), args)
	}
	return scope + " IN (" + strings.Join(masks, ",") + ")", nil
}

func readableMasks(object string, permitted func(metadata.RowScopes) bool) []string {
	var masks []string
	for _, mask := range []metadata.RowScopes{metadata.ScopeAll, metadata.ScopeAll | metadata.ScopeOwn, metadata.ScopeAll | metadata.ScopeGroup, metadata.AnyScope} {
		if permitted(mask) {
			masks = append(masks, fmt.Sprint(mask))
		}
		if object == "TaskList" && permitted(mask|metadata.ScopePersonalList) {
			masks = append(masks, fmt.Sprint(mask|metadata.ScopePersonalList))
		}
		if object == "TaskList" && permitted(mask|metadata.ScopeListGuest) {
			masks = append(masks, fmt.Sprint(mask|metadata.ScopeListGuest))
		}
	}
	return masks
}

// A computed condition or sort must inherit every restriction of the
// projected result. Narrowing a polymorphic link also reads its type.
func (t *recordTx) queryPermits(object string, a metadata.Attribute) (func(metadata.RowScopes) bool, error) {
	allowed := func(key string) bool { use := t.cat.AttributeUse(object, key); return use.Visible && use.Filterable }
	if !allowed(a.Key) || !records.ReadableField(t.cat, t.actor, object, a.Field) {
		return nil, records.ErrInvalid
	}
	if a.Storage == "derived" {
		guard, err := t.computationAccess(object, a.Field)
		if err != nil {
			return nil, err
		}
		if guard == nil {
			return nil, records.ErrInvalid
		}
		return guard, nil
	}
	var pairedKey string
	pairedRole := "type"
	if a.Role == "type" {
		pairedRole = "id"
	}
	if b, link := t.cat.RelationBinding(object, a.Field); link && b.TargetObject == "" {
		for _, attr := range t.cat.Attributes(object) {
			if attr.Field == a.Field && attr.Role == pairedRole {
				pairedKey = attr.Key
				break
			}
		}
		if pairedKey == "" || !allowed(pairedKey) {
			return nil, records.ErrInvalid
		}
	}
	d := t.decisions[object]
	return func(mask metadata.RowScopes) bool {
		return d.PermitsValue("read", mask, a.Field, a.Key) && (pairedKey == "" || d.PermitsValue("read", mask, a.Field, pairedKey))
	}, nil
}

// queryColumn runs after the calling path binds its visibility guard.
func (t *recordTx) queryColumn(object string, a metadata.Attribute, alias string) (string, error) {
	if a.Kind == "objectType" {
		return alias + ".object_key", nil
	}
	col := alias + "." + attr(a.Key)
	if a.Storage == "reference" {
		if b, ok := t.cat.RelationBinding(object, a.Field); ok && b.Reversed {
			// A unique inverse has its FK on the target row. Resolve the
			// physical ID first to distinguish a hidden target from no link.
			return "(SELECT inv.id FROM " + objectTable(b.OwnerObject) + " inv WHERE inv." + attr(b.OwnerField+"Id") + "=" + alias + ".id)", nil
		}
	}
	if a.Storage != "derived" {
		return col, nil
	}
	calc, ok := t.cat.Computation(object, a.Field)
	if !ok {
		return "", records.ErrInvalid
	}
	if calc.Stored {
		return col, nil
	}
	value, _, err := computationSQL(t.cat, object, a.Field, alias)
	if err != nil {
		return "", err
	}
	// An empty link cannot evaluate a target's constant or null-coalescing
	// expression as if a target row existed.
	if alias != "o" {
		value = "CASE WHEN " + alias + ".id IS NOT NULL THEN " + value + " END"
	}
	return "(" + value + ")", nil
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
	plan.usesClock = plan.usesClock || root.UsesClock()
	compiler := filterCompiler{tx: t, tagNames: t.actor.KeyID != "", object: object, plan: plan, args: &plan.args, joins: make(map[string]pathSource)}
	stmt, err := compiler.node(root)
	if err == nil && plan.source != nil && compiler.inputs == nil {
		return "", records.ErrInvalid
	}
	return stmt, err
}

const maxQueryJoins = expressions.MaxQueryJoins

type filterCompiler struct {
	tagNames    bool // Only caller-authored v1 filters have label literals.
	tx          *recordTx
	object      string
	plan        *selection
	args        *[]any
	joins       map[string]pathSource
	memberJoins int
	inputs      *queryInputs
	inverse     *expressions.Predicate
}

type pathSource struct{ alias, scope, guard string }
type operand struct{ sql, guard, kind string }

// A relation picker can apply a predicate authored on either endpoint.
// Resolve the direction once per operand, including nested function inputs.
func (c *filterCompiler) scalarInput(key string, source bool) (operand, error) {
	if source != (c.inverse != nil) {
		return c.source(key)
	}
	return c.resolve(key)
}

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
	if path.Index != nil {
		rows, err := c.linkRows(queryList{indexed: true, target: path.Target, projection: path.Projection, object: path.Object, field: path.Attribute.Field, alias: source.alias, operand: operand{kind: path.Kind + "[]"}})
		if err != nil {
			return operand{}, err
		}
		alias := fmt.Sprintf("indexed%d", c.memberJoins)
		c.plan.tables += fmt.Sprintf(" LEFT JOIN LATERAL (%s) %s ON %s.ordinal=%d", rows, alias, alias, int64(*path.Index)+1)
		return operand{alias + ".value", combineGuards(guard, alias+".visible IS NOT FALSE"), path.Kind}, nil
	}
	col, err := t.queryColumn(path.Object, path.Attribute, source.alias)
	return operand{col, guard, path.Attribute.Kind}, err
}

func (c *filterCompiler) bindPath(path expressions.Path) (pathSource, string, error) {
	t := c.tx
	c.plan.usesClock = c.plan.usesClock || t.cat.PathUsesClock(path)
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
	if a.Kind == "objectType" && path.Kind == "objectType" {
		return c.bindObjectType(source, guard, path.Object, a)
	}
	return source, guard, nil
}

// A left join keeps rows with an empty link. A nonempty link whose target
// failed the authorization predicate is unavailable, even under NOT/isNull.
func (c *filterCompiler) join(parent pathSource, step expressions.Step) (pathSource, error) {
	t := c.tx
	fk, err := t.queryColumn(step.Object, step.Link, parent.alias)
	if err != nil {
		return pathSource{}, err
	}
	identity := fk + ":" + step.Target
	if j, ok := c.joins[identity]; ok {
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
	guard := "(" + parent.guard + " AND (" + parent.alias + ".id IS NULL OR (" + visible + " AND " + availableLink(fk, alias) + ")))"
	source := pathSource{alias, alias + ".query_scope", guard}
	c.joins[identity] = source
	return source, nil
}

// The graph excludes archived targets from membership. Their retained FK
// represents an empty link until restore. An active but invisible target
// must still yield unknown, including for isNull and NOT.
func availableLink(fk, alias string) string {
	return "(" + fk + " IS NULL OR " + alias + ".id IS NOT NULL OR EXISTS (SELECT FROM " + lifecycle + " archived WHERE archived.id=" + fk + " AND archived.deleted_at IS NOT NULL))"
}

func (c *filterCompiler) node(n *expressions.Node) (string, error) {
	if len(n.Args) > 0 {
		if field, values := n.MembershipList(); field != "" && c.inverse == nil {
			return c.has(field, values)
		}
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
	fx := n.LeftExpr != nil || n.RightExpr != nil
	if fx {
		object, source := c.object, ""
		if c.plan.source != nil {
			source = c.plan.source.Object
		}
		if c.inverse != nil {
			object, source = source, object
		}
		if err := expressions.CheckCurrencies(c.tx.cat, n, object, source); err != nil {
			return "", err
		}
	} else {
		if stmt, handled, err := c.collection(n); handled || err != nil {
			return stmt, err
		}
	}
	a, b := n.Operands()
	left, err := c.formulaOperand(a, fx)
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
	if b != nil {
		right, err = c.formulaOperand(b, fx)
		if err != nil {
			return "", err
		}
		if err = expressions.Validate(n.Op, left.kind, right.kind); err != nil {
			return "", err
		}
	} else {
		v, err := c.literal(n, left.kind)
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
		// Literal rejects null. For a direct column, expose the B-tree equality
		// to the planner and make a stored null false even under NOT. Keep
		// the ACL guard outside both terms so hidden data stays unknown.
		// Generated text columns use deterministic database equality. An
		// explicit COLLATE "C" here would prevent using their plain indexes.
		if n.Op == "eq" && !fx && left.sql == "o."+attr(n.Field) {
			return guarded(left.guard, left.sql+" IS NOT NULL AND "+left.sql+" = "+right.sql), nil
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
	case "endsWith":
		return "COALESCE(starts_with(reverse(" + lowerQueryText(a) + "),reverse(" + lowerQueryText(b) + ")),FALSE)"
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
