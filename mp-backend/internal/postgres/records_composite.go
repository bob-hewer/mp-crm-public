package postgres

import (
	"encoding/json"
	"slices"
	"strings"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

func (t *recordTx) compositeMember(object, field, constraint string) bool {
	for _, key := range t.compositeKeys[object] {
		if (constraint == "" || key.Constraint == constraint) && slices.Contains(key.Fields, field) {
			return true
		}
	}
	return false
}

type compositeEdit struct {
	ID      string         `json:"id"`
	Fresh   bool           `json:"fresh"`
	Values  map[string]any `json:"patch"`
	address endpoint
}

// The physical FK assignment might come from an inverse field. Report the
// submitted endpoint only. Fetch retained terms inside PostgreSQL so hidden
// columns and other record IDs never appear in a diagnostic.
func (g *recordGraph) previewCompositeKeys(plan relationPlan, chosen map[records.Ref]map[string]bool) error {
	if len(g.t.compositeKeys) == 0 {
		return nil
	}
	nodes := map[string][]*plannedRecord{}
	assignments := map[string][]endpoint{}
	touched := map[string]bool{}
	for _, node := range g.nodes {
		if len(node.data.Columns) > 0 {
			object := node.ref.Object
			touched[object] = true
			nodes[object] = append(nodes[object], node)
		}
	}
	for _, ep := range sortedEndpoints(g.single) {
		object := ep.anchor.Object
		touched[object] = true
		assignments[object] = append(assignments[object], ep)
	}
	for _, object := range sortedKeys(touched) {
		for _, key := range g.t.compositeKeys[object] {
			edits := map[string]*compositeEdit{}
			add := func(ref records.Ref, attr string, value any, at endpoint) {
				entry := edits[ref.ID]
				if entry == nil {
					entry = &compositeEdit{ID: ref.ID, Fresh: g.isNew(ref), Values: map[string]any{}}
					edits[ref.ID] = entry
				}
				entry.Values[schema.AttributeColumn(attr)] = value
				if chosen[at.anchor][at.field] && entry.address.field == "" {
					entry.address = at
				}
			}
			for _, node := range nodes[object] {
				for _, attr := range key.Attributes {
					if v, ok := node.data.Columns[attr]; ok {
						field, _ := g.t.cat.RecordInputField(object, attr)
						add(node.ref, attr, v, endpoint{node.ref, field})
					}
				}
			}
			for _, ep := range assignments[object] {
				if slices.Contains(key.Fields, ep.field) {
					var value any
					if next := g.single[ep]; next.ID != "" {
						value = next.ID
					}
					add(ep.anchor, ep.field+"Id", value, plan.submitted[ep])
				}
			}
			if err := g.t.checkCompositeEdits(object, key, edits); err != nil {
				return err
			}
		}
	}
	return nil
}

// jsonb_populate_record overlays a partial edit on the accepted row. Draft
// UUIDs never borrow stored values, even if a caller reuses an existing ID.
// Plain SQL equality gives the same NULL semantics as the UNIQUE index.
func (t *recordTx) checkCompositeEdits(object string, key schema.CompositeKey, edits map[string]*compositeEdit) error {
	var pending []*compositeEdit
	var selected []string
	for _, id := range sortedKeys(edits) {
		pending = append(pending, edits[id])
		if edits[id].address.field != "" {
			selected = append(selected, id)
		}
	}
	if len(selected) == 0 {
		return nil
	}
	payload, err := json.Marshal(pending)
	if err != nil {
		return err
	}
	columns := make([]string, len(key.Attributes))
	for i, name := range key.Attributes {
		columns[i] = attr(name)
	}
	table := objectTable(object)
	using := " USING (" + strings.Join(columns, ",") + ")"
	sql := `WITH edits AS MATERIALIZED (
 SELECT u.id,u.fresh,v.` + strings.Join(columns, ",v.") + `
 FROM jsonb_to_recordset($1::jsonb) AS u(id uuid,fresh boolean,patch jsonb)
 LEFT JOIN ` + table + ` s ON s.id=u.id AND NOT u.fresh
 CROSS JOIN LATERAL jsonb_populate_record(s,u.patch) AS v
 ), candidate AS (SELECT * FROM edits WHERE id=ANY($2::text[]::uuid[]))
 SELECT min(id::text) FROM (
 SELECT c.id FROM candidate c JOIN edits e` + using + ` WHERE e.id<>c.id
 UNION ALL
 SELECT c.id FROM candidate c JOIN ` + table + ` existing` + using + `
 WHERE NOT EXISTS (SELECT FROM edits x WHERE NOT x.fresh AND x.id=existing.id)
 ) conflicts`
	var conflict *string
	if err := t.QueryRow(t.ctx, sql, string(payload), selected).Scan(&conflict); err != nil {
		return err
	}
	if conflict != nil {
		return fieldIssue(edits[*conflict].address, "unique")
	}
	return nil
}
