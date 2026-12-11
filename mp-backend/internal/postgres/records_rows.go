package postgres

import (
	"encoding/json"
	"fmt"
	"strings"

	"mpcrm/internal/core/schema"
)

type newRows struct {
	values  []map[string]any
	columns map[string]bool
}

// The outer transaction owns all writes. Within it, use one data-modifying
// statement for all new concrete rows. PostgreSQL checks even immediate FKs at
// statement end, so required references may point to a later node or form cycles.
func (g *recordGraph) writeRecords() error {
	batch := map[string]*newRows{}
	var ids, types []string
	for _, id := range sortedKeys(g.nodes) {
		node := g.nodes[id]
		if !node.create {
			// Release old unique values before new rows claim them. A later
			// failure at any point in the graph rolls this update back.
			if err := g.updateScalars(node); err != nil {
				return err
			}
			continue
		}
		obj := node.ref.Object
		ids = append(ids, id)
		types = append(types, obj)
		rows := batch[obj]
		if rows == nil {
			rows = &newRows{columns: map[string]bool{}}
			batch[obj] = rows
		}
		values := map[string]any{"id": id}
		for key, val := range node.data.Columns {
			values[schema.AttributeColumn(key)] = val
			rows.columns[key] = true
		}
		for key := range g.t.defs.Objects[obj].Relations {
			e := endpoint{node.ref, key}
			if r, ok := g.single[e]; ok && r.ID != "" {
				values[schema.AttributeColumn(key+"Id")] = r.ID
				rows.columns[key+"Id"] = true
			}
		}
		rows.values = append(rows.values, values)
	}
	if len(ids) > 0 {
		_, err := g.t.Exec(g.t.ctx, "WITH ids AS (INSERT INTO "+accountIdentities+"(id,object_key) SELECT id::uuid,object_key FROM unnest($1::text[],$2::text[]) AS n(id,object_key) RETURNING id) INSERT INTO "+lifecycle+"(id,version) SELECT id,1 FROM ids", ids, types)
		if err != nil {
			return err
		}
		var inserts []string
		args := []any{g.t.actor.SubjectID}
		for _, obj := range sortedKeys(batch) {
			rows := batch[obj]
			raw, err := json.Marshal(rows.values)
			if err != nil {
				return err
			}
			args = append(args, string(raw))
			cols := []string{"id", attr("createdAt"), attr("createdById"), attr("updatedAt"), attr("updatedById")}
			selectList := []string{"v.id", "transaction_timestamp()", "$1::uuid", "transaction_timestamp()", "$1::uuid"}
			for _, k := range sortedKeys(rows.columns) {
				col := attr(k)
				cols = append(cols, col)
				selectList = append(selectList, "v."+col)
			}
			table := objectTable(obj)
			inserts = append(inserts, fmt.Sprintf("i%d AS (INSERT INTO %s (%s) SELECT %s FROM pg_catalog.jsonb_populate_recordset(NULL::%s,$%d::jsonb) v)", len(inserts), table, strings.Join(cols, ","), strings.Join(selectList, ","), table, len(args)))
		}
		if _, err := g.t.Exec(g.t.ctx, "WITH "+strings.Join(inserts, ",")+" SELECT true", args...); err != nil {
			return err
		}
	}
	return nil
}

func (g *recordGraph) updateScalars(update *plannedRecord) error {
	if len(update.data.Columns) == 0 {
		return nil
	}
	table := objectTable(update.ref.Object)
	physical := map[string]any{}
	var assign []string
	for _, k := range sortedKeys(update.data.Columns) {
		col := attr(k)
		assign = append(assign, col+"=v."+col)
		physical[schema.AttributeColumn(k)] = update.data.Columns[k]
	}
	raw, err := json.Marshal(physical)
	if err != nil {
		return err
	}
	_, err = g.t.Exec(g.t.ctx, "UPDATE "+table+" o SET "+strings.Join(assign, ",")+" FROM pg_catalog.jsonb_populate_record(NULL::"+table+",$1::jsonb) v WHERE o.id=$2", string(raw), update.ref.ID)
	return err
}
