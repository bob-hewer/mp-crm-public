package postgres

import (
	"encoding/json"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

// previewUnique checks the requested, successfully decoded assignments. The
// caller authorizes every node/field and verifies existing versions first.
// A concurrent transaction can still claim the key before a subsequent save.
func (t *recordTx) previewUnique(g *records.Graph, decoded map[records.Ref]records.Input, target records.Ref, fields map[string]bool) ([]records.FieldError, error) {
	var issues []records.FieldError
	nodes := g.Records()
	for _, field := range sortedKeys(fields) {
		if !fields[field] {
			continue
		}
		if _, ok := decoded[target].Values[field]; !ok {
			continue
		}
		if _, ok := schema.UniqueFieldConstraint(t.cat, target.Object, field); !ok {
			continue
		}
		_, ft, _ := t.cat.RecordField(target.Object, field)
		columns := previewUniqueColumns(field, ft)
		var edits []map[string]any
		released := []string{}
		for _, node := range nodes {
			ref := node.Ref()
			if ref.Object != target.Object {
				continue
			}
			in := decoded[ref]
			if _, ok := in.Values[field]; !ok {
				continue
			}
			edit := map[string]any{"id": ref.ID}
			for _, column := range columns {
				value := in.Columns[column]
				if ft.Relation != "" {
					if refs := in.Relations[field]; len(refs) == 1 {
						value = refs[0].ID
					}
				}
				edit[schema.AttributeColumn(column)] = value
			}
			edits = append(edits, edit)
			if !node.IsDraft() {
				released = append(released, ref.ID)
			}
		}
		// The inverse replacement also releases its previous ACTIVE member,
		// even without a separate owner-node assignment. Soft-deleted rows
		// retain their SQL keys and are not part of this replacement.
		if refs := decoded[target].Relations[field]; len(refs) == 1 {
			if b, ok := t.cat.RelationBinding(target.Object, field); ok && !b.Reversed && b.InverseField != "" {
				replacement := decoded[refs[0]].Relations[b.InverseField]
				if len(replacement) == 1 && replacement[0] == target {
					prior, err := t.members(refs[0], b.InverseField)
					if err != nil {
						return nil, err
					}
					for _, member := range prior {
						if member != target {
							released = append(released, member.ID)
						}
					}
				}
			}
		}
		conflict, err := t.previewKeyOccupied(target, columns, edits, released)
		if err != nil {
			return nil, err
		}
		if conflict {
			code := "unique"
			if ft.Relation != "" {
				code = "relation_occupied"
			}
			issues = append(issues, records.FieldError{Object: target.Object, ID: target.ID, Field: field, Code: code})
		}
	}
	return issues, nil
}

// Decoded ordinary fields supply physical column values. A collection uses
// its one JSONB column. A single link stores the id from the decoded reference.
func previewUniqueColumns(key string, ft metadata.FieldType) []string {
	if ft.Collection {
		return []string{key}
	}
	var cols []string
	for _, a := range ft.Attributes {
		if a.Storage == "column" || a.Storage == "reference" && a.Role == "id" {
			cols = append(cols, key+a.Suffix)
		}
	}
	return cols
}

func (t *recordTx) previewKeyOccupied(target records.Ref, columns []string, edits []map[string]any, released []string) (bool, error) {
	raw, err := json.Marshal(edits)
	if err != nil {
		return false, err
	}
	keys := make([]string, len(columns))
	for i, col := range columns {
		keys[i] = attr(col)
	}
	table := objectTable(target.Object)
	// Use the same PostgreSQL conversion as writeRow, then plain equality on
	// every member of the key. NULL never conflicts in a modeled UNIQUE key.
	// Include retained/deleted rows here: the physical constraint covers them.
	keyList := strings.Join(keys, ",")
	using := " USING (" + keyList + ")"
	query := `WITH edits AS (SELECT id,` + keyList + ` FROM pg_catalog.jsonb_populate_recordset(NULL::` + table + `, $1::jsonb)),
 candidate AS (SELECT * FROM edits WHERE id=$2)
 SELECT EXISTS (SELECT FROM edits AS e JOIN candidate AS c` + using + ` WHERE e.id<>c.id)
 OR EXISTS (SELECT FROM ` + table + ` AS s JOIN candidate AS c` + using + ` WHERE NOT(s.id=ANY($3::text[]::uuid[])))`
	var conflict bool
	err = t.QueryRow(t.ctx, query, string(raw), target.ID, released).Scan(&conflict)
	return conflict, err
}
