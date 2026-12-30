package postgres

import (
	"encoding/json"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

// Presence and membership share the same authorization guards and collection
// rows. A hidden input stays unknown, including under NOT.
func (c *filterCompiler) collection(n *expressions.Node) (string, bool, error) {
	if c.inverse != nil && (n.Op == "has" || n.Op == "isNull") && c.inverse.Inputs[n.Field].Kind == "relation" {
		// The open card supplies this whole leaf. Preserve unknown until the
		// enclosing SQL expression has applied its grouping and negations.
		ref := c.inputs.graph.Root().Ref()
		in := c.tx.ruleInputs(c.inputs.graph)
		if err := in.load([]records.Ref{ref}); err != nil {
			return "", true, err
		}
		path := c.inverse.Inputs[n.Field]
		condition := &expressions.Predicate{Tree: n, Inputs: map[string]expressions.Path{n.Field: path}}
		match, err := in.evaluateInputs(ref, records.Ref{}, condition, nil)
		if err != nil {
			return "", true, err
		}
		switch match {
		case expressions.True:
			return "TRUE", true, nil
		case expressions.False:
			return "FALSE", true, nil
		default:
			return "NULL::boolean", true, nil
		}
	}
	switch n.Op {
	case "isNull":
		if c.inverse == nil {
			if link, single, err := c.singleLink(n.Field); err != nil {
				return "", true, err
			} else if single {
				return guarded(link.guard, link.alias+".id IS NULL"), true, nil
			}
		}
		rows, _, guard, err := c.aggregateInput(n.Field, false)
		if rows == "" || err != nil {
			return "", false, err
		}
		return guarded(guard, "NOT EXISTS ("+rows+")"), true, nil
	case "has":
		pred, err := c.has(n.Field, []any{n.Value})
		return pred, true, err
	case "oneOf", "notOneOf", "contains", "notContains":
	default:
		return "", false, nil
	}
	var item operand
	var list queryList
	var err error
	if n.Op == "oneOf" || n.Op == "notOneOf" {
		item, err = c.scalarInput(n.Field, false)
		if err != nil {
			return "", true, err
		}
		switch {
		case n.Reference != "":
			list, err = c.listInput(n.Reference, false)
		case n.Source != "":
			list, err = c.listInput(n.Source, true)
		default:
			var normalized any
			normalized, err = c.literal(n, item.kind)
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
		list, err = c.listInput(n.Field, false)
		if err != nil {
			// A scalar text field keeps its substring semantics.
			if n.Op == "contains" && err == records.ErrInvalid {
				return "", false, nil
			}
			return "", true, err
		}
		switch {
		case n.Reference != "":
			item, err = c.scalarInput(n.Reference, false)
		case n.Source != "":
			item, err = c.scalarInput(n.Source, true)
		default:
			var normalized any
			normalized, err = c.literal(n, list.kind)
			if err != nil {
				return "", true, err
			}
			if list.tags {
				name, ok := normalized.(string)
				if !ok || !records.ValidSearchTag(name, true) {
					return "", true, records.ErrInvalid
				}
				catalog, err := c.tx.tagCatalog()
				if err != nil {
					return "", true, err
				}
				// Unknown labels match no key. Keep the usual SQL guard so
				// negation cannot reveal a hidden field.
				tag, _ := catalog.FindLabel(name)
				normalized = tag.Key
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

// Reuse the authorized path join. A missing FK or an archived target is
// empty. An active but hidden or mismatched target stays unknown under NOT.
func (c *filterCompiler) singleLink(field string) (pathSource, bool, error) {
	_, target, single := c.tx.cat.DisplayLink(c.object, field)
	if !single {
		return pathSource{}, false, nil
	}
	a, err := expressions.LinkAttribute(c.tx.cat, c.object, field)
	if err != nil {
		return pathSource{}, true, err
	}
	joined, err := c.join(pathSource{alias: "o", guard: "TRUE"}, expressions.Step{Object: c.object, Link: a, Target: target})
	return joined, true, err
}

// Alternatives for a single authorized link share the target subquery.
// Validate every literal before binding the array, including actor values.
func (c *filterCompiler) has(field string, values []any) (string, error) {
	ids := make([]string, len(values))
	for i, value := range values {
		id, err := c.tx.environment().Literal("has", "relation", value)
		if err != nil {
			return "", err
		}
		ids[i] = id.(string)
	}
	var needle string
	if len(ids) == 1 {
		needle = addArg(c.args, ids[0]) + "::text::uuid"
	} else {
		needle = "ANY(" + addArg(c.args, ids) + "::text[]::uuid[])"
	}
	if link, single, err := c.singleLink(field); err != nil {
		return "", err
	} else if single {
		return guarded(link.guard, "COALESCE("+link.alias+".id="+needle+",FALSE)"), nil
	}
	a, err := expressions.LinkAttribute(c.tx.cat, c.object, field)
	if err != nil {
		return "", err
	}
	guard, err := c.tx.queryVisibility(c.object, a, c.args)
	if err != nil {
		return "", err
	}
	_, target, _ := strings.Cut(field, ":")
	pred, err := c.memberOfLink(queryList{object: c.object, field: a.Field, alias: "o", target: target}, needle)
	if err != nil {
		return "", err
	}
	return guarded(guard, pred), nil
}

type queryList struct {
	tags    bool
	indexed bool
	operand
	object, field, alias, target string
	role                         string
	projection                   *expressions.Path
}

func (c *filterCompiler) listInput(key string, source bool) (queryList, error) {
	if source == (c.inverse != nil) {
		return c.listField(key)
	}
	if c.plan.source == nil {
		return queryList{}, records.ErrInvalid
	}
	if _, err := expressions.ResolveCollection(c.tx.cat, c.plan.source.Object, key); err != nil {
		return queryList{}, err
	}
	v, err := c.source(key)
	return queryList{operand: v}, err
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
	list := queryList{target: path.Target, projection: path.Projection, operand: operand{kind: path.Kind, guard: guard}}
	if path.Attribute.Storage == "reference" {
		list.object, list.field, list.alias = path.Object, path.Attribute.Field, source.alias
	} else {
		list.tags = c.tagNames && path.Attribute.Field == c.tx.cat.TagField(path.Object)
		list.sql = source.alias + "." + attr(path.Attribute.Field)
		_, ft, _ := c.tx.cat.RecordField(path.Object, path.Attribute.Field)
		if len(ft.Attributes) > 1 {
			// The physical JSON items are keyed by role. Keep the query's
			// public attribute key and its ACL separate from that JSON key.
			list.role = addArg(c.args, path.Attribute.Role) + "::text"
		}
	}
	return list, nil
}

// Preserve typed equality, including differently formatted decimal strings.
var elementCast = map[string]string{"objectType": "text", "integer": "bigint", "decimal": "numeric", "date": "date", "datetime": "timestamptz", "text": "text", "boolean": "boolean", "uuid": "uuid"}

func (c *filterCompiler) includes(list queryList, item operand) (string, error) {
	if list.object != "" {
		return c.memberOfLink(list, item.sql)
	}
	return includesJSON(list, item)
}

func includesJSON(list queryList, item operand) (string, error) {
	rows, err := jsonListRows(list)
	if err != nil {
		return "", err
	}
	if (item.kind == "text" || item.kind == "objectType") && list.role == "" {
		// The JSONB existence operator checks whole strings in a top-level array.
		return "COALESCE((" + list.sql + ") ? (" + item.sql + ")::text,FALSE)", nil
	}
	return "COALESCE(" + item.sql + " IN (SELECT value FROM (" + rows + ") inputs),FALSE)", nil
}

func emptyJSON(list queryList) (string, error) {
	rows, err := jsonListRows(list)
	if err != nil {
		return "", err
	}
	return "NOT EXISTS (" + rows + ")", nil
}

func jsonListRows(list queryList) (string, error) {
	cast, ok := elementCast[strings.TrimSuffix(list.kind, "[]")]
	if !ok {
		return "", records.ErrInvalid
	}
	if list.role != "" {
		return "SELECT (element->>" + list.role + ")::" + cast + " AS value,ordinal FROM jsonb_array_elements(" + list.sql + ") WITH ORDINALITY AS valueset(element,ordinal)", nil
	}
	return "SELECT element::" + cast + " AS value,ordinal FROM jsonb_array_elements_text(" + list.sql + ") WITH ORDINALITY AS valueset(element,ordinal)", nil
}

// A scalar argument belongs to the caller's ordinary expression path.
func (c *filterCompiler) aggregateInput(key string, source bool) (rowsSQL, kind, guard string, err error) {
	object := c.object
	if source != (c.inverse != nil) {
		if c.plan.source == nil {
			return "", "", "", records.ErrInvalid
		}
		object = c.plan.source.Object
	}
	if _, err := expressions.ResolveCollection(c.tx.cat, object, key); err != nil {
		return "", "", "", nil
	}
	list, err := c.listInput(key, source)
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
	if list.kind == "objectType[]" && list.projection == nil {
		c.memberJoins++
		if len(c.joins)+c.memberJoins > maxQueryJoins {
			return "", records.ErrInvalid
		}
		visible, err := t.visibleObjectTypes(list.object, list.field, c.args)
		if err != nil {
			return "", err
		}
		return "SELECT v.object_key AS value,row_number() OVER (ORDER BY e.source_position NULLS FIRST,v.object_key,v.id) AS ordinal FROM " + edgeTable(list.object, list.field) + " e JOIN (" + visible + ") v ON v.id=e.target_id WHERE e.source_id=" + list.alias + ".id", nil
	}
	b, ok := t.cat.RelationBinding(list.object, list.field)
	target := b.TargetObject
	if target == "" {
		target = list.target
	}
	if !ok || target == "" || !t.cat.ObjectUse(target).Filterable {
		return "", records.ErrInvalid
	}
	if err := t.allow(target, "read"); err != nil {
		return "", err
	}
	scope := t.scopeFilter(target, t.decisions[target], "read", c.args)
	// Each membership predicate has its own correlated relation scope. Only
	// the candidate's to-one prefix can share joins with other predicates.
	c.memberJoins++
	if list.projection != nil {
		c.memberJoins += len(list.projection.Steps)
		if list.projection.Kind == "objectType" {
			c.memberJoins++
		}
	}
	if len(c.joins)+c.memberJoins > maxQueryJoins {
		return "", records.ErrInvalid
	}
	tables := " FROM " + objectTable(target) + " o JOIN " + accountIdentities +
		" i ON i.id=o.id AND i.object_key=" + addArg(c.args, target) + " LEFT JOIN " + lifecycle + " l ON l.id=o.id"
	member := "o.id"
	visibility, projected := "", ""
	if suffix := list.projection; suffix != nil {
		nested := filterCompiler{tx: t, object: target, plan: &selection{}, args: c.args, joins: make(map[string]pathSource)}
		source, guard, err := nested.bindPath(*suffix)
		if err != nil {
			return "", err
		}
		tables += nested.plan.tables
		if list.indexed {
			// Rank readable members before checking their projected field.
			// A hidden value consumes its position and makes the result unknown.
			visibility = ",(" + guard + ") IS TRUE AS visible"
			projected = ",v.visible"
		} else {
			scope += " AND " + guard
		}
		member, err = t.queryColumn(suffix.Object, suffix.Attribute, source.alias)
		if err != nil {
			return "", err
		}
		if suffix.Kind == "text" {
			member += ` COLLATE "C"`
		}
	}
	visible := "SELECT o.id," + member + " AS member" + visibility + tables + " WHERE " + activeClause(target) + " AND " + scope
	from, key, value := t.projectedRelationStorage(b, c.args)
	return "SELECT v.member AS value,row_number() OVER (ORDER BY " + relationPosition(b, "e") + " NULLS FIRST,v.id) AS ordinal" + projected + " FROM " + from + " e JOIN (" + visible + ") v ON v.id=e." + value +
		" WHERE e." + key + "=" + list.alias + ".id", nil
}
