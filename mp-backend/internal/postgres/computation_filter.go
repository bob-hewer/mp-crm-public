package postgres

import (
	"encoding/json"
	"fmt"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/metadata"
)

// A published calculation has no request parameters or actor. Resolve
// operands through the calculation compiler (including staged columns) and
// delegate comparisons and list membership to the query implementation.
func (c *fieldSQL) rollupCondition(member string, paths map[string]expressions.Path, n *expressions.Node) (fieldTerm, error) {
	var failures []string
	if len(n.Args) > 0 {
		var parts []string
		for _, child := range n.Args {
			term, err := c.rollupCondition(member, paths, child)
			if err != nil {
				return fieldTerm{}, err
			}
			parts = append(parts, "("+term.sql+")")
			failures = append(failures, term.failure)
		}
		var sql string
		switch n.Op {
		case "not":
			sql = "NOT " + parts[0]
		case "and", "or":
			sql = strings.Join(parts, " "+strings.ToUpper(n.Op)+" ")
		default:
			return fieldTerm{}, formula.ErrInvalid
		}
		return fieldTerm{sql: sql, failure: firstFailure(failures)}, nil
	}
	field := func(key string) (operand, error) {
		path, ok := paths[key]
		if !ok {
			return operand{}, formula.ErrInvalid
		}
		if path.Kind == "relation" {
			// Follow the link even for an ID test. The FK alone would miss
			// inverse links and include targets removed from the active graph.
			b, ok := c.catalog.RelationBinding(path.Object, path.Attribute.Field)
			if !ok || b.TargetObject == "" || !c.catalog.SingularLink(path.Object, path.Attribute.Field) {
				return operand{}, formula.ErrInvalid
			}
			p := c.prefix(member, []metadata.PathStep{{Object: path.Object, Link: path.Attribute, Target: b.TargetObject}})
			return operand{kind: path.Kind, sql: p.selectValue(p.row + ".id")}, nil
		}
		if strings.HasSuffix(path.Kind, "[]") {
			p := c.prefix(member, path.Steps)
			return operand{kind: path.Kind, sql: p.selectValue(p.row + "." + attr(path.Attribute.Field))}, nil
		}
		v, _, err := c.scalar(member, path)
		failures = append(failures, v.failure)
		return operand{kind: v.kind, sql: v.sql}, err
	}
	left, err := field(n.Field)
	if err != nil {
		return fieldTerm{}, err
	}
	if n.Op == "isNull" {
		if strings.HasSuffix(left.kind, "[]") {
			sql, err := emptyJSON(c.rollupList(left, paths[n.Field]))
			return fieldTerm{sql: sql}, err
		}
		return fieldTerm{sql: left.sql + " IS NULL", failure: firstFailure(failures)}, nil
	}
	var right operand
	if n.Reference != "" {
		right, err = field(n.Reference)
	} else {
		right, err = rollupLiteral(n, left.kind)
	}
	if err != nil {
		return fieldTerm{}, err
	}
	result := fieldTerm{failure: firstFailure(failures)}
	if n.Op == "has" {
		result.sql = comparisonSQL("eq", left, right)
	} else if strings.HasSuffix(left.kind, "[]") || strings.HasSuffix(right.kind, "[]") {
		list, item, path := left, right, paths[n.Field]
		if strings.HasSuffix(right.kind, "[]") {
			list, item, path = right, left, paths[n.Reference]
		}
		result.sql, err = includesJSON(c.rollupList(list, path), item)
		if n.Op == "notOneOf" || n.Op == "notContains" {
			result.sql = "NOT (" + result.sql + ")"
		}
	} else {
		result.sql = comparisonSQL(n.Op, left, right)
	}
	return result, err
}

func (c *fieldSQL) rollupList(value operand, path expressions.Path) queryList {
	list := queryList{operand: value}
	if path.Attribute.Field != "" {
		_, ft, _ := c.catalog.RecordField(path.Object, path.Attribute.Field)
		if len(ft.Attributes) > 1 {
			list.role = "E'" + calculationEscape.Replace(path.Attribute.Role) + "'::text"
		}
	}
	return list
}

func rollupLiteral(n *expressions.Node, kind string) (operand, error) {
	v, err := expressions.Literal(n.Op, kind, n.Value)
	if err != nil {
		return operand{}, err
	}
	if n.Op == "has" {
		kind = "uuid"
	}
	if n.Op == "oneOf" || n.Op == "notOneOf" {
		data, err := json.Marshal(v)
		return operand{kind: kind + "[]", sql: "E'" + calculationEscape.Replace(string(data)) + "'::jsonb"}, err
	}
	kind = strings.TrimSuffix(kind, "[]")
	cast, ok := elementCast[kind]
	if !ok {
		return operand{}, formula.ErrInvalid
	}
	return operand{kind: kind, sql: "E'" + calculationEscape.Replace(fmt.Sprint(v)) + "'::" + cast}, nil
}
