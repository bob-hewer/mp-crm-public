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

type analyticsColumn struct {
	alias, kind       string
	ungroupedCurrency bool
	virtual           bool
}

// Keys affect membership, so rows outside the key's read scope cannot even
// form a null group. A measure instead masks only its own unreadable values.
// A key can also supply a measure because its guard already limits every row.
func (t *recordTx) analyticsInput(d presentation.Dataset, field string, plan *selection, inputs *[]string) (analyticsColumn, error) {
	path, err := expressions.ResolvePath(t.cat, d.Object, field)
	if err != nil || len(path.Steps) > 0 || path.Kind == "objectType" {
		return analyticsColumn{}, records.ErrInvalid
	}
	a := path.Attribute
	guard, err := t.visibleAt(d.Object, a, plan.mask, &plan.args)
	if err != nil {
		return analyticsColumn{}, err
	}
	col, err := t.queryColumn(d.Object, a, "o")
	if err != nil {
		return analyticsColumn{}, err
	}
	if slices.Contains(d.GroupBy, field) {
		if guard != "TRUE" {
			plan.from += " AND (" + guard + ")"
		}
	} else {
		col = guarded(guard, col)
	}
	v := analyticsColumn{alias: "v" + strconv.Itoa(len(*inputs)), kind: path.Kind}
	v.ungroupedCurrency = t.defs.Objects[d.Object].Fields[a.Field].Type == "currency" && t.cat.FixedCurrency(path) == "" &&
		!slices.Contains(d.GroupBy, a.Field+"Currency")
	if a.Storage == "derived" {
		calc, ok := t.cat.Computation(d.Object, a.Field)
		v.virtual = ok && !calc.Stored
	}
	*inputs = append(*inputs, col+" AS "+v.alias)
	return v, nil
}

func (t *recordTx) analyticsSQL(d presentation.Dataset, plan *selection) (string, []string, error) {
	var inputs, results, groups, kinds []string
	columns := make(map[string]analyticsColumn)
	for _, field := range d.GroupBy {
		v, err := t.analyticsInput(d, field, plan, &inputs)
		if err != nil {
			return "", nil, err
		}
		columns[field] = v
		groups = append(groups, v.alias)
		kinds = append(kinds, v.kind)
		alias := v.alias
		if v.kind == "decimal" {
			alias += "::text"
		}
		results = append(results, "to_jsonb("+alias+")")
	}
	materialize := false
	for _, m := range d.Measures {
		if m.Field == "" {
			kinds = append(kinds, "integer")
			results = append(results, "to_jsonb(count(*))")
			continue
		}
		v, shared := columns[m.Field]
		if !shared {
			var err error
			v, err = t.analyticsInput(d, m.Field, plan, &inputs)
			if err != nil {
				return "", nil, err
			}
			columns[m.Field] = v
		}
		if m.Op != "count" && v.ungroupedCurrency {
			return "", nil, records.ErrInvalid
		}
		// PostgreSQL can inline a projected value at each use, including
		// both SUM and COUNT inside an exact AVG. Materialize only for
		// repeated virtual inputs so stored columns can stream directly.
		if v.virtual && (shared || m.Op == "avg") {
			materialize = true
		}
		name := strings.ToUpper(m.Op)
		result, err := expressions.CallResult(name, []string{v.kind})
		if err != nil {
			return "", nil, err
		}
		expr, err := reductionColumnSQL(name, v.kind, v.alias)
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
	source := "SELECT " + strings.Join(inputs, ",") + plan.tables + plan.from
	reduce := "SELECT " + strings.Join(results, ",") + " FROM "
	var stmt string
	if materialize {
		stmt = "WITH selection AS MATERIALIZED (" + source + ") " + reduce + "selection"
	} else {
		stmt = reduce + "(" + source + ") selection"
	}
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
