package postgres

import (
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

type uniqueEdit struct {
	ID    string         `json:"id"`
	Fresh bool           `json:"fresh"`
	Patch map[string]any `json:"patch"`
	// Addresses point to submitted fields, possibly on the inverse side.
	addresses map[string]endpoint
}

type uniqueCheck struct {
	key     schema.CompositeKey
	code    string
	targets map[string]endpoint
}

// Build the proposed physical row once, even when several edited fields or
// keys overlap. Unselected peers participate in swaps and comparisons but
// never acquire an error on behalf of the selected record.
func (g *recordGraph) previewUnique(plan relationPlan, chosen map[records.Ref]map[string]bool) error {
	byObject := map[string]map[string]*uniqueEdit{}
	add := func(ref records.Ref, field, column string, value any, at endpoint) {
		if len(g.t.uniqueFields[ref.Object][field].Fields) == 0 && !g.t.compositeMember(ref.Object, field, "") {
			return
		}
		edits := byObject[ref.Object]
		if edits == nil {
			edits = map[string]*uniqueEdit{}
			byObject[ref.Object] = edits
		}
		entry := edits[ref.ID]
		if entry == nil {
			entry = &uniqueEdit{ID: ref.ID, Fresh: g.isNew(ref), Patch: map[string]any{}, addresses: map[string]endpoint{}}
			edits[ref.ID] = entry
		}
		entry.Patch[schema.AttributeColumn(column)] = value
		if chosen[at.anchor][at.field] {
			entry.addresses[field] = at
		}
	}
	for _, node := range g.nodes {
		for col, v := range node.data.Columns {
			field, _ := g.t.cat.RecordInputField(node.ref.Object, col)
			add(node.ref, field, col, v, endpoint{node.ref, field})
		}
	}
	for ep, next := range g.single {
		var v any
		if next.ID != "" {
			v = next.ID
		}
		add(ep.anchor, ep.field, ep.field+"Id", v, plan.submitted[ep])
	}
	var issues []error
	seen := map[endpoint]bool{}
	for _, object := range sortedKeys(byObject) {
		edits := byObject[object]
		var pending []*uniqueEdit
		for _, id := range sortedKeys(edits) {
			pending = append(pending, edits[id])
		}
		var checks []uniqueCheck
		addCheck := func(key schema.CompositeKey, code string) {
			var targets map[string]endpoint
			for _, edit := range pending {
				for _, field := range key.Fields {
					if ep, ok := edit.addresses[field]; ok {
						if targets == nil {
							targets = map[string]endpoint{}
						}
						targets[edit.ID] = ep
						break
					}
				}
			}
			if len(targets) > 0 {
				checks = append(checks, uniqueCheck{key, code, targets})
			}
		}
		for _, field := range sortedKeys(g.t.uniqueFields[object]) {
			code := "unique"
			if _, ok := g.t.cat.RelationBinding(object, field); ok {
				code = "relation_occupied"
			}
			addCheck(g.t.uniqueFields[object][field], code)
		}
		for _, key := range g.t.compositeKeys[object] {
			addCheck(key, "unique")
		}
		if len(checks) == 0 {
			continue
		}
		payload, err := json.Marshal(pending)
		if err != nil {
			return err
		}
		// Bound planning work on unusually wide objects with many individual keys.
		for part := range slices.Chunk(checks, 32) {
			conflicts, err := g.t.uniqueConflicts(object, string(payload), part)
			if err != nil {
				return err
			}
			for _, hit := range conflicts {
				check := part[hit.index]
				at := check.targets[hit.id]
				if !seen[at] {
					issues = append(issues, fieldIssue(at, check.code))
					seen[at] = true
				}
			}
		}
	}
	return errors.Join(issues...)
}

type uniqueConflict struct {
	index int
	id    string
}

// PostgreSQL converts edits using the same typed columns as a write.
// Overlay retained attributes only for existing nodes, even on a UUID
// collision. Equality keeps NULLs distinct. Only active business rows participate.
// Each branch matches the corresponding index predicate and shares the row image.
func (t *recordTx) uniqueConflicts(object, payload string, checks []uniqueCheck) ([]uniqueConflict, error) {
	table := objectTable(object)
	args := []any{payload}
	columns := map[string]bool{}
	branches := make([]string, len(checks))
	for i, check := range checks {
		for _, col := range check.key.Columns {
			columns[col] = true
		}
		selected := addArg(&args, sortedKeys(check.targets))
		branches[i] = `SELECT ` + strconv.Itoa(i) + ` AS ordinal,c.id FROM edits c
 WHERE c.id=ANY(` + selected + `::text[]::uuid[]) AND (
 EXISTS (SELECT FROM edits x WHERE x.id<>c.id AND ` + equalColumns(check.key.Columns) + `)
 OR EXISTS (SELECT FROM ` + table + ` x WHERE ` + activeKeyPredicate(object, "x") + equalColumns(check.key.Columns) + `
 AND NOT EXISTS (SELECT FROM edits e WHERE NOT e.fresh AND e.id=x.id)))`
	}
	sql := `WITH edits AS MATERIALIZED (
 SELECT u.id,u.fresh,v.` + strings.Join(sortedKeys(columns), ",v.") + `
 FROM jsonb_to_recordset($1::jsonb) AS u(id uuid,fresh boolean,patch jsonb)
 LEFT JOIN ` + table + ` s ON s.id=u.id AND NOT u.fresh
 CROSS JOIN LATERAL jsonb_populate_record(s,u.patch) AS v
 ) ` + strings.Join(branches, " UNION ALL ") + ` ORDER BY ordinal,id`
	rows, err := t.Query(t.ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var hits []uniqueConflict
	for rows.Next() {
		var hit uniqueConflict
		if err := rows.Scan(&hit.index, &hit.id); err != nil {
			return nil, err
		}
		hits = append(hits, hit)
	}
	return hits, rows.Err()
}

func equalColumns(cols []string) string {
	return "(x." + strings.Join(cols, ",x.") + ")=(c." + strings.Join(cols, ",c.") + ")"
}
