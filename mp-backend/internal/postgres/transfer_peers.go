package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/migrations"
)

// ImportPeers compares the remaining source rows against each other. The
// proposed schema can include objects and columns with no SQL storage yet.
func (r *RecordRepository) ImportPeers(ctx context.Context, p access.Principal, base string, candidate *metadata.Catalog, rows []records.Node) (map[string][]records.DuplicateMatch, error) {
	matches := map[string][]records.DuplicateMatch{}
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.authorizeImport(base); err != nil {
			return err
		}
		if candidate == nil || len(rows) > records.MaxRequestRecords {
			return records.ErrInvalid
		}
		groups := map[string][]records.Node{}
		seen := map[string]bool{}
		for _, row := range rows {
			if seen[row.ID] || !records.ValidID(row.ID) || !candidate.InstanceObject(row.Object) {
				return records.ErrInvalid
			}
			seen[row.ID] = true
			groups[row.Object] = append(groups[row.Object], row)
		}
		if len(groups) == len(rows) {
			return nil
		}
		if candidate.Digest() != base {
			t = newRecordTx(ctx, t.Tx, recordModelFor(candidate, t.kanban), p, t.rules)
		}
		model, err := schema.Project(candidate)
		if err != nil {
			return metadata.ErrInvalidChange
		}
		for _, object := range sortedKeys(groups) {
			if len(groups[object]) < 2 {
				continue
			}
			if err := t.compareImportPeers(object, groups[object], model.Tables[schema.ObjectTable(object)], matches); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return matches, nil
}

func (t *recordTx) compareImportPeers(object string, rows []records.Node, types map[string]string, matches map[string][]records.DuplicateMatch) error {
	if err := t.allow(object, "read"); err != nil {
		return err
	}
	if !t.cat.ObjectUse(object).Filterable || !t.cat.ObjectSetting(object, "/settings/indexes").Visible {
		return nil
	}
	// Match the priority and visibility of the normal duplicate search.
	var keys []matchKey
	for _, field := range sortedKeys(t.uniqueFields[object]) {
		keys = append(keys, matchKey{t.uniqueFields[object][field], true})
	}
	for _, group := range t.compositeKeys[object] {
		keys = append(keys, matchKey{group, true})
	}
	for _, hint := range t.duplicateKeys[object] {
		field := hint.Fields[0]
		if _, unique := t.uniqueFields[object][field]; !unique || t.isFreeText(object, field) {
			keys = append(keys, matchKey{hint, false})
		}
	}
	if len(keys) == 0 {
		return nil
	}
	allowed := map[string]bool{}
	for _, key := range keys {
		for _, col := range key.Columns {
			allowed[col] = false
		}
	}
	for _, attr := range t.cat.Attributes(object) {
		col := schema.AttributeColumn(attr.Key)
		if _, indexed := allowed[col]; !indexed {
			continue
		}
		if !t.cat.FieldSetting(object, attr.Field, "/key").Visible || !metadata.QueryEnabled(t.defs.Objects[object].Fields[attr.Field], "filter") {
			continue
		}
		permits, err := t.queryPermits(object, attr)
		if errors.Is(err, records.ErrInvalid) {
			continue
		}
		if err != nil {
			return err
		}
		allowed[col] = permits(metadata.ScopeAll)
	}
	keys = slices.DeleteFunc(keys, func(k matchKey) bool {
		return slices.ContainsFunc(k.Columns, func(col string) bool { return !allowed[col] })
	})
	if len(keys) == 0 {
		return nil
	}

	patches := make([]map[string]any, len(rows))
	for i, row := range rows {
		values, err := t.importMatchValues(row)
		if err != nil {
			return err
		}
		input, err := t.decoder.DecodeMatchValues(t.actor, object, values)
		if err != nil {
			return err
		}
		patch := map[string]any{"pos": i}
		for attr, value := range input.Columns {
			if col := schema.AttributeColumn(attr); allowed[col] {
				patch[col] = value
			}
		}
		// Intra-package links can identify a key before either endpoint
		// exists. Import validation checks external references separately.
		for field, refs := range input.Relations {
			col := schema.AttributeColumn(field + "Id")
			if allowed[col] && len(refs) == 1 && t.cat.ObjectUse(refs[0].Object).Filterable {
				patch[col] = refs[0].ID
			}
		}
		patches[i] = patch
	}
	payload, err := json.Marshal(patches)
	if err != nil {
		return records.ErrInvalid
	}
	for part := range slices.Chunk(keys, 32) {
		if err := t.findImportPeers(object, rows, patches, payload, part, types, matches); err != nil {
			return err
		}
	}
	return nil
}

// Each complete key identifies its earliest input row. A batch of 200
// identical rows yields at most 199 results per key.
func (t *recordTx) findImportPeers(object string, rows []records.Node, patches []map[string]any, payload []byte, keys []matchKey, types map[string]string, matches map[string][]records.DuplicateMatch) error {
	columns := map[string]bool{}
	var branches []string
	for i, key := range keys {
		var partition, complete []string
		for _, col := range key.Columns {
			columns[col] = true
			expr := pgx.Identifier{col}.Sanitize()
			complete = append(complete, expr+" IS NOT NULL")
			if !key.unique && t.isFreeText(object, key.Fields[0]) {
				expr = migrations.FoldedText(expr)
			}
			partition = append(partition, expr)
		}
		branches = append(branches, "SELECT pos, "+strconv.Itoa(i)+" AS reason, min(pos) OVER (PARTITION BY "+strings.Join(partition, ",")+") AS peer FROM proposed WHERE "+strings.Join(complete, " AND "))
	}
	// Column names and SQL types come exclusively from the schema projector.
	decl := []string{"pos integer"}
	for _, col := range sortedKeys(columns) {
		if types[col] == "" {
			return metadata.ErrInvalidChange
		}
		decl = append(decl, pgx.Identifier{col}.Sanitize()+" "+types[col])
	}
	stmt := "WITH proposed AS MATERIALIZED (SELECT * FROM jsonb_to_recordset($1::jsonb) AS p(" + strings.Join(decl, ",") + ")) " +
		"SELECT pos,reason,peer FROM (" + strings.Join(branches, " UNION ALL ") + ") hits WHERE pos<>peer ORDER BY pos,reason"
	result, err := t.Query(t.ctx, stmt, string(payload))
	if err != nil {
		return err
	}
	var pos, reason, peer int
	_, err = pgx.ForEachRow(result, []any{&pos, &reason, &peer}, func() error {
		key := keys[reason]
		if !key.unique {
			for _, col := range key.Columns {
				if value, ok := patches[pos][col].(string); ok && strings.TrimSpace(value) == "" {
					return nil
				}
			}
			if _, unique := t.uniqueFields[object][key.Fields[0]]; unique && patches[pos][key.Columns[0]] == patches[peer][key.Columns[0]] {
				return nil // the exact reason for this text already won
			}
		}
		id := rows[pos].ID
		matches[id] = append(matches[id], records.DuplicateMatch{ID: rows[peer].ID, Fields: slices.Clone(key.Fields), Unique: key.unique, GroupID: key.GroupID})
		return nil
	})
	return err
}
