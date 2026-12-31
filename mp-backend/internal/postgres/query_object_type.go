package postgres

import (
	"errors"
	"fmt"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func (c *filterCompiler) literal(n *expressions.Node, kind string) (any, error) {
	v, err := c.tx.environment().Literal(n.Op, kind, n.Value)
	if err != nil || strings.TrimSuffix(kind, "[]") != "objectType" || v == nil {
		return v, err
	}
	lhs, _ := n.Operands()
	object, key := c.object, lhs.Field
	if lhs.Op == "source" {
		key = lhs.Source
	}
	if (lhs.Op == "source") != (c.inverse != nil) {
		if c.plan.source == nil {
			return nil, records.ErrInvalid
		}
		object = c.plan.source.Object
	}
	path, err := c.tx.cat.QueryPath(object, key, kind == "objectType[]")
	if err != nil || expressions.ValidateObjectTypes(c.tx.cat, path, v) != nil {
		return nil, records.ErrInvalid
	}
	items, ok := v.([]any)
	if !ok {
		items = []any{v}
	}
	for _, item := range items {
		if err := c.tx.allow(item.(string), "read"); err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				return nil, records.ErrInvalid
			}
			return nil, err
		}
	}
	return v, nil
}

// The discriminator is stored on the identity, not the referencing row.
// Unrestricted targets share one identity lookup. Only own/group scopes
// require consulting the concrete object table.
func (t *recordTx) visibleObjectTypes(object, field string, args *[]any) (string, error) {
	var all, conditions []string
	for _, target := range t.cat.RelationTargets(object, field) {
		if !t.cat.ObjectUse(target).Filterable {
			continue
		}
		if err := t.allow(target, "read"); err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				continue
			}
			return "", err
		}
		scope := t.scopeFilter(target, t.decisions[target], "read", args)
		if scope == "TRUE" && target != "User" {
			all = append(all, target)
			continue
		}
		test := "i.object_key=" + addArg(args, target) + " AND " + activeClause(target)
		if scope != "TRUE" {
			test += " AND EXISTS (SELECT FROM " + objectTable(target) + " o WHERE o.id=i.id AND " + scope + ")"
		}
		conditions = append(conditions, "("+test+")")
	}
	if len(all) > 0 {
		conditions = append(conditions, "(i.object_key=ANY("+addArg(args, all)+"::text[]) AND "+activeClause(all[0])+")")
	}
	if len(conditions) == 0 {
		return "", records.ErrInvalid
	}
	return "SELECT i.id, i.object_key FROM " + accountIdentities + " i LEFT JOIN " + lifecycle + " l ON l.id=i.id WHERE " + strings.Join(conditions, " OR "), nil
}

func (c *filterCompiler) bindObjectType(parent pathSource, guard, object string, a metadata.Attribute) (pathSource, string, error) {
	fk := parent.alias + "." + attr(a.Field+"Id")
	key := fk + ":#type"
	source, ok := c.joins[key]
	if !ok {
		if len(c.joins)+c.memberJoins >= maxQueryJoins {
			return pathSource{}, "", records.ErrInvalid
		}
		visible, err := c.tx.visibleObjectTypes(object, a.Field, c.args)
		if err != nil {
			return pathSource{}, "", err
		}
		source.alias = fmt.Sprintf("path%d", len(c.joins))
		c.plan.tables += " LEFT JOIN (" + visible + ") " + source.alias + " ON " + source.alias + ".id=" + fk
		c.joins[key] = source
	}
	return source, combineGuards(guard, availableLink(fk, source.alias)), nil
}

func objectTypes(kind string, refs []records.Ref) (any, error) {
	if kind == "objectType" {
		if len(refs) == 0 {
			return nil, nil
		}
		if len(refs) != 1 {
			return nil, records.ErrInvalid
		}
		return refs[0].Object, nil
	}
	values := make([]any, len(refs))
	for i, r := range refs {
		values[i] = r.Object
	}
	return values, nil
}

// Group by object so a draft cannot supply an unchecked discriminator and
// validation never performs a query per edge.
func (in *queryInputs) visibleTypes(t *recordTx, refs []records.Ref) ([]records.Ref, error) {
	groups := map[string][]records.Ref{}
	for _, r := range refs {
		groups[r.Object] = append(groups[r.Object], r)
	}
	allowed := map[records.Ref]bool{}
	for _, target := range sortedKeys(groups) {
		if !t.cat.ObjectUse(target).Filterable {
			continue
		}
		ids, err := in.memberValues(t, groups[target], target, nil)
		if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		for _, id := range ids {
			allowed[records.Ref{Object: target, ID: id.(string)}] = true
		}
	}
	var visible []records.Ref
	for _, ref := range refs {
		if allowed[ref] {
			visible = append(visible, ref)
		}
	}
	return visible, nil
}
