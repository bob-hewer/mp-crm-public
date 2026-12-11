package postgres

import (
	"encoding/json"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

// Membership always compares one scalar and one collection. Both directions
// share the same predicate. Apply negation inside authorization so a hidden
// collection or scalar is still unknown after NOT.
func (c *filterCompiler) collection(n *expressions.Node) (string, bool, error) {
	switch n.Op {
	case "has":
		a, err := expressions.LinkAttribute(c.tx.cat, c.object, n.Field)
		if err != nil {
			return "", true, err
		}
		guard, err := c.tx.queryVisibility(c.object, a, c.args)
		if err != nil {
			return "", true, err
		}
		id, err := expressions.Literal("has", "relation", n.Value)
		if err != nil {
			return "", true, err
		}
		pred, err := c.memberOfLink(queryList{object: c.object, field: n.Field, alias: "o"}, addArg(c.args, id)+"::text::uuid")
		if err != nil {
			return "", true, err
		}
		return guarded(guard, pred), true, nil
	case "oneOf", "notOneOf", "contains", "notContains":
	default:
		return "", false, nil
	}
	var item operand
	var list queryList
	var err error
	if n.Op == "oneOf" || n.Op == "notOneOf" {
		item, err = c.resolve(n.Field)
		if err != nil {
			return "", true, err
		}
		switch {
		case n.Reference != "":
			list, err = c.listField(n.Reference)
		case n.Source != "":
			list.operand, err = c.source(n.Source)
		default:
			var normalized any
			normalized, err = expressions.Literal(n.Op, item.kind, n.Value)
			if err != nil {
				return "", true, err
			}
			// One parameter keeps the statement shape independent of the list length.
			data, marshalErr := json.Marshal(normalized)
			if marshalErr != nil {
				return "", true, marshalErr
			}
			list.operand = operand{addArg(c.args, string(data)) + "::jsonb", "TRUE", item.kind + "[]"}
		}
		if err == nil {
			err = expressions.Validate(n.Op, item.kind, list.kind)
		}
	} else {
		list, err = c.listField(n.Field)
		if err != nil {
			// A scalar text field keeps its substring semantics.
			if n.Op == "contains" && err == records.ErrInvalid {
				return "", false, nil
			}
			return "", true, err
		}
		switch {
		case n.Reference != "":
			item, err = c.resolve(n.Reference)
		case n.Source != "":
			item, err = c.source(n.Source)
		default:
			var normalized any
			normalized, err = expressions.Literal(n.Op, list.kind, n.Value)
			if err != nil {
				return "", true, err
			}
			kind := strings.TrimSuffix(list.kind, "[]")
			arg := addArg(c.args, normalized)
			switch kind {
			case "date", "datetime", "decimal", "uuid":
				arg += "::text::" + elementCast[kind]
			}
			item = operand{arg, "TRUE", kind}
		}
		if err == nil {
			err = expressions.Validate(n.Op, list.kind, item.kind)
		}
	}
	if err != nil {
		return "", true, err
	}
	pred, err := c.includes(list, item)
	if err != nil {
		return "", true, err
	}
	if n.Op == "notOneOf" || n.Op == "notContains" {
		pred = "NOT (" + pred + ")"
	}
	return guarded(combineGuards(list.guard, item.guard), pred), true, nil
}

type queryList struct {
	operand
	object, field, alias string
	projection           *expressions.Path
}

func (c *filterCompiler) listField(key string) (queryList, error) {
	path, err := expressions.ResolveCollection(c.tx.cat, c.object, key)
	if err != nil {
		return queryList{}, err
	}
	source, guard, err := c.bindPath(path)
	if err != nil {
		return queryList{}, err
	}
	list := queryList{projection: path.Projection, operand: operand{kind: path.Kind, guard: guard}}
	if path.Attribute.Storage == "reference" {
		list.object, list.field, list.alias = path.Object, path.Attribute.Field, source.alias
	} else {
		list.sql = source.alias + "." + attr(path.Attribute.Field)
	}
	return list, nil
}

// Preserve typed equality, including differently formatted decimal strings.
var elementCast = map[string]string{"integer": "bigint", "decimal": "numeric", "date": "date", "datetime": "timestamptz", "text": "text", "boolean": "boolean", "uuid": "uuid"}

func (c *filterCompiler) includes(list queryList, item operand) (string, error) {
	if list.object != "" {
		return c.memberOfLink(list, item.sql)
	}
	rows, err := jsonListRows(list)
	if err != nil {
		return "", err
	}
	if item.kind == "text" {
		// The JSONB existence operator checks whole strings in a top-level array.
		return "COALESCE((" + list.sql + ") ? (" + item.sql + ")::text,FALSE)", nil
	}
	return "COALESCE(" + item.sql + " IN (" + rows + "),FALSE)", nil
}

func jsonListRows(list queryList) (string, error) {
	cast, ok := elementCast[strings.TrimSuffix(list.kind, "[]")]
	if !ok {
		return "", records.ErrInvalid
	}
	return "SELECT element::" + cast + " AS value FROM jsonb_array_elements_text(" + list.sql + ") AS valueset(element)", nil
}

// A scalar argument belongs to the caller's ordinary expression path.
func (c *filterCompiler) aggregateInput(key string, source bool) (rowsSQL, kind, guard string, err error) {
	object := c.object
	if source {
		if c.plan.source == nil {
			return "", "", "", records.ErrInvalid
		}
		object = c.plan.source.Object
	}
	if _, err := expressions.ResolveCollection(c.tx.cat, object, key); err != nil {
		return "", "", "", nil
	}
	var list queryList
	if source {
		list.operand, err = c.source(key)
	} else {
		list, err = c.listField(key)
	}
	if err != nil {
		return "", "", "", err
	}
	if list.object != "" {
		rowsSQL, err = c.linkRows(list)
	} else {
		rowsSQL, err = jsonListRows(list)
	}
	return rowsSQL, list.kind, list.guard, err
}

// Match only a visible, live target. The target subquery has its own o/i/l
// aliases so it can reuse the ordinary row policy without alias rewriting.
// Compare the needle outside that subquery so o refers to the candidate.
func (c *filterCompiler) memberOfLink(list queryList, needle string) (string, error) {
	rows, err := c.linkRows(list)
	if err != nil {
		return "", err
	}
	return "EXISTS (SELECT FROM (" + rows + ") members WHERE members.value=" + needle + ")", nil
}

func (c *filterCompiler) linkRows(list queryList) (string, error) {
	t := c.tx
	b, ok := t.cat.RelationBinding(list.object, list.field)
	if !ok || b.TargetObject == "" || !t.cat.ObjectUse(b.TargetObject).Filterable {
		return "", records.ErrInvalid
	}
	target := b.TargetObject
	if err := t.allow(target, "read"); err != nil {
		return "", err
	}
	scope := t.scopeFilter(target, t.decisions[target], "read", c.args)
	// Each membership predicate has its own correlated relation scope. Only
	// the candidate's to-one prefix can share joins with other predicates.
	c.memberJoins++
	if list.projection != nil {
		c.memberJoins += len(list.projection.Steps)
	}
	if len(c.joins)+c.memberJoins > maxQueryJoins {
		return "", records.ErrInvalid
	}
	tables := " FROM " + objectTable(target) + " o JOIN " + accountIdentities +
		" i ON i.id=o.id AND i.object_key=" + addArg(c.args, target) + " LEFT JOIN " + lifecycle + " l ON l.id=o.id"
	member := "o.id"
	if suffix := list.projection; suffix != nil {
		nested := filterCompiler{tx: t, object: target, plan: &selection{}, args: c.args, joins: make(map[string]pathSource)}
		source, guard, err := nested.bindPath(*suffix)
		if err != nil {
			return "", err
		}
		tables += nested.plan.tables
		scope += " AND " + guard
		member = source.alias + "." + attr(suffix.Attribute.Key)
		if suffix.Kind == "text" {
			member += ` COLLATE "C"`
		}
	}
	visible := "SELECT o.id," + member + " AS member" + tables + " WHERE " + activeClause(target) + " AND " + scope
	from, key, value := objectTable(b.OwnerObject), "id", attr(b.OwnerField+"Id")
	if b.OwnerCardinality == "many" {
		from, key, value = edgeTable(b.OwnerObject, b.OwnerField), "source_id", "target_id"
	}
	if b.Reversed {
		key, value = value, key
	}
	return "SELECT v.member AS value FROM " + from + " e JOIN (" + visible + ") v ON v.id=e." + value +
		" WHERE e." + key + "=" + list.alias + ".id", nil
}
