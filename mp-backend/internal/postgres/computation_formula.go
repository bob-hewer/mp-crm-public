package postgres

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

var errFormulaResult = errors.New("calculated value does not fit its field")

// Evaluate the checked SQL against the final graph, then run each result
// through the target codec before assignment. A bulk publication can affect
// the whole object, so keep only one page of values in memory.
func (s calculationStep) applyFormula(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, ids []string, expression string, capture func(string, string, json.RawMessage)) ([]string, error) {
	const batch = 256
	field, typ, _ := c.RecordField(s.object, s.field)
	table := objectTable(s.object)
	var cols, vals, previous []string
	for _, key := range s.columns {
		col := attr(key)
		cols = append(cols, col)
		vals = append(vals, "v."+col)
		if capture != nil {
			previous = append(previous, "to_jsonb(o."+col+")")
		}
	}
	selects := append([]string{"o.id::text", "to_jsonb(" + expression + ")"}, previous...)
	where := activeClause(s.object)
	var args []any
	if ids != nil {
		where += " AND o.id=ANY(" + addArg(&args, ids) + "::text[]::uuid[])"
	}
	query := "SELECT " + strings.Join(selects, ",") + " FROM " + table + " o LEFT JOIN " + lifecycle + " l ON l.id=o.id WHERE " + where
	dest, src := strings.Join(cols, ","), strings.Join(vals, ",")
	update := "UPDATE " + table + " dst SET (" + dest + ")=ROW(" + src + ") FROM pg_catalog.jsonb_populate_recordset(NULL::" + table +
		", $1::jsonb) v WHERE dst.id=v.id AND ROW(dst." + strings.Join(cols, ",dst.") + ") IS DISTINCT FROM ROW(" + src + ") RETURNING dst.id::text"
	var changed []string
	var last string
	for {
		input := query
		params := args
		if last != "" {
			input += " AND o.id > " + addArg(&params, last) + "::uuid"
		}
		rows, err := tx.Query(ctx, input+" ORDER BY o.id LIMIT "+strconv.Itoa(batch), params...)
		if err != nil {
			return nil, err
		}
		var values []map[string]any
		old := map[string][]json.RawMessage{}
		var raw json.RawMessage
		before := make([]json.RawMessage, len(previous))
		scan := []any{&last, &raw}
		for i := range before {
			scan = append(scan, &before[i])
		}
		_, err = pgx.ForEachRow(rows, scan, func() error {
			var value any
			if raw != nil {
				dec := json.NewDecoder(bytes.NewReader(raw))
				dec.UseNumber()
				if err := dec.Decode(&value); err != nil {
					return err
				}
			}
			if s.kind == "decimal" || s.kind == "integer" {
				if _, valid := records.QueryScalar(s.kind, value); !valid {
					return resultOverflow{id: last}
				}
			}
			columns, err := records.FormulaColumns(s.field, field, typ, value)
			if err != nil {
				return errFormulaResult
			}
			row := map[string]any{"id": last}
			for key, v := range columns {
				row[schema.AttributeColumn(key)] = v
			}
			values = append(values, row)
			if capture != nil {
				old[last] = append([]json.RawMessage(nil), before...)
				clear(before)
			}
			return nil
		})
		if err != nil || len(values) == 0 {
			return changed, err
		}
		rows, err = tx.Query(ctx, update, values)
		if err != nil {
			return nil, err
		}
		var id string
		_, err = pgx.ForEachRow(rows, []any{&id}, func() error {
			if capture != nil {
				for i, key := range s.columns {
					capture(id, key, old[id][i])
				}
			}
			if ids != nil {
				changed = append(changed, id)
			}
			return nil
		})
		if err != nil || len(values) < batch {
			return changed, err
		}
	}
}
