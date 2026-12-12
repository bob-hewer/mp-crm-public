package postgres

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// Keys affect membership, so rows outside the key's read scope cannot even
// form a null group. A measure instead masks only its own unreadable values.
// This keeps count(*) and independent measures useful on the same chart.
func (t *recordTx) analyticsInput(d presentation.Dataset, field string, plan *selection) (operand, error) {
	path, err := expressions.ResolvePath(t.cat, d.Object, field)
	if err != nil || len(path.Steps) > 0 || path.Kind == "objectType" {
		return operand{}, records.ErrInvalid
	}
	a := path.Attribute
	guard, err := t.queryVisibility(d.Object, a, &plan.args)
	if err != nil {
		return operand{}, err
	}
	col, err := t.queryColumn(d.Object, a, "o")
	return operand{sql: col, guard: guard, kind: path.Kind}, err
}

func (t *recordTx) analyticsSQL(d presentation.Dataset, plan *selection) (string, []string, error) {
	var inputs, results, groups, kinds []string
	for i, field := range d.GroupBy {
		v, err := t.analyticsInput(d, field, plan)
		if err != nil {
			return "", nil, err
		}
		alias := "g" + strconv.Itoa(i)
		if v.guard != "TRUE" {
			plan.from += " AND (" + v.guard + ")"
		}
		inputs = append(inputs, v.sql+" AS "+alias)
		groups = append(groups, alias)
		kinds = append(kinds, v.kind)
		if v.kind == "decimal" {
			alias += "::text"
		}
		results = append(results, "to_jsonb("+alias+")")
	}
	for i, m := range d.Measures {
		if m.Field == "" {
			kinds = append(kinds, "integer")
			results = append(results, "to_jsonb(count(*))")
			continue
		}
		v, err := t.analyticsInput(d, m.Field, plan)
		if err != nil {
			return "", nil, err
		}
		// Never combine amounts from multiple currencies into one number.
		if m.Op != "count" {
			path, _ := expressions.ResolvePath(t.cat, d.Object, m.Field)
			field := path.Attribute.Field
			if t.defs.Objects[d.Object].Fields[field].Type == "currency" && t.cat.FixedCurrency(path) == "" &&
				!slices.Contains(d.GroupBy, field+"Currency") {
				return "", nil, records.ErrInvalid
			}
		}
		name := strings.ToUpper(m.Op)
		result, err := expressions.CallResult(name, []string{v.kind})
		if err != nil {
			return "", nil, err
		}
		alias := "m" + strconv.Itoa(i)
		inputs = append(inputs, guarded(v.guard, v.sql)+" AS "+alias)
		expr, err := reductionColumnSQL(name, v.kind, alias)
		if err != nil {
			return "", nil, err
		}
		if name == "COUNT" {
			result = "integer"
		} else if result == "decimal" {
			expr = "trim_scale(" + expr + ")::text"
		}
		kinds = append(kinds, result)
		results = append(results, "to_jsonb("+expr+")")
	}
	if len(inputs) == 0 {
		inputs = []string{"1"}
	}
	stmt := "SELECT " + strings.Join(results, ",") + " FROM (SELECT " + strings.Join(inputs, ",") + plan.tables + plan.from + ") selection"
	if len(groups) > 0 {
		terms := strings.Join(groups, ",")
		stmt += " GROUP BY " + terms + " ORDER BY " + terms + " LIMIT " + strconv.Itoa(records.MaxRequestRecords+1)
	}
	return stmt, kinds, nil
}

func (t *recordTx) aggregateGroups(d presentation.Dataset, plan selection) ([]presentation.Group, error) {
	stmt, kinds, err := t.analyticsSQL(d, &plan)
	if err != nil {
		return nil, err
	}
	rows, err := t.Query(t.ctx, stmt, plan.args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []presentation.Group{}
	raw := make([]json.RawMessage, len(kinds))
	dest := make([]any, len(kinds))
	for i := range raw {
		dest[i] = &raw[i]
	}
	remaining := queryPageBytes
	for rows.Next() {
		// Truncation would make a partial chart look like a complete total.
		if len(result) == records.MaxRequestRecords {
			return nil, records.ErrQueryTooLarge
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		values := make([]any, len(kinds))
		for i, b := range raw {
			if len(b) == 0 {
				continue
			}
			value, err := jsonutil.ParseValue(b)
			if err != nil {
				return nil, err
			}
			var ok bool
			values[i], ok = records.QueryScalar(kinds[i], value)
			if !ok {
				return nil, records.ErrInvalid
			}
		}
		n := len(d.GroupBy)
		group := presentation.Group{Keys: values[:n], Values: values[n:]}
		group.Drilldown, err = d.Drilldown(group.Keys)
		if err != nil {
			return nil, err
		}
		if err = consumeViewBytes(&remaining, group); err != nil {
			return nil, err
		}
		result = append(result, group)
	}
	return result, rows.Err()
}
