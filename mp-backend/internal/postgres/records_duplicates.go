package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

func (r *RecordRepository) Duplicates(ctx context.Context, p access.Principal, object string, values map[string]any, excludeID string) ([]records.DuplicateMatch, error) {
	var hits []records.DuplicateMatch
	err := r.run(ctx, p, func(t *recordTx) error {
		var err error
		hits, err = t.duplicateMatches(object, values, excludeID, false)
		return err
	})
	if err != nil {
		return nil, err
	}
	return hits, nil
}

type matchKey struct {
	schema.CompositeKey
	unique bool
}

// Use the write codecs for the proposed values, then the read and filter
// permissions of the matched row. Hidden records still occupy their indexes.
func (t *recordTx) duplicateMatches(object string, values map[string]any, excludeID string, exactOnly bool) ([]records.DuplicateMatch, error) {
	if len(values) == 0 || excludeID != "" && !records.ValidID(excludeID) {
		return nil, records.ErrInvalid
	}
	if err := t.allow(object, "read"); err != nil {
		return nil, err
	}
	if !schema.HasTrashMarker(object) || !t.cat.ObjectUse(object).Filterable {
		return nil, records.ErrForbidden
	}
	var in records.Input
	var err error
	if exactOnly {
		in, err = t.decoder.DecodeDraftValues(t.actor, records.Ref{Object: object, ID: records.NewID()}, values, true)
	} else {
		in, err = t.decoder.DecodeMatchValues(t.actor, object, values)
	}
	if err != nil {
		return nil, err
	}
	var hints []schema.CompositeKey
	if !exactOnly && t.cat.ObjectSetting(object, "/settings/duplicateFields").Visible {
		hints = t.duplicateKeys[object]
	}
	patch := map[string]any{}
	for col, value := range in.Columns {
		patch[schema.AttributeColumn(col)] = value
	}
	for field, refs := range in.Relations {
		if len(refs) != 1 {
			continue
		}
		_, unique := t.uniqueFields[object][field]
		suggested := slices.ContainsFunc(hints, func(k schema.CompositeKey) bool { return k.Fields[0] == field })
		if !unique && !suggested && !t.compositeMember(object, field, "") {
			continue
		}
		if !t.cat.ObjectUse(refs[0].Object).Filterable {
			if exactOnly {
				return nil, records.ErrForbidden
			}
			continue
		}
		if err := t.checkReadableTargets(refs[0].Object, []string{refs[0].ID}); err != nil {
			if !exactOnly && (errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound)) {
				continue
			}
			return nil, err
		}
		patch[schema.AttributeColumn(field+"Id")] = refs[0].ID
	}
	var keys []matchKey
	for _, field := range sortedKeys(in.Values) {
		if key, ok := t.uniqueFields[object][field]; ok {
			if exactOnly || t.cat.FieldSetting(object, field, "/settings/unique").Visible {
				keys = append(keys, matchKey{key, true})
			}
		}
	}
	if exactOnly || t.cat.ObjectSetting(object, "/settings/uniqueSets").Visible {
		for _, key := range t.compositeKeys[object] {
			keys = append(keys, matchKey{key, true})
		}
	}
	for _, key := range hints {
		field := key.Fields[0]
		if _, ok := in.Values[field]; !ok {
			continue
		}
		// A unique field already yields an exact match. Free text can also
		// produce case-insensitive suggestions for a distinct stored spelling.
		if _, hard := t.uniqueFields[object][field]; hard && !t.isFreeText(object, field) {
			continue
		}
		if slices.ContainsFunc(key.Columns, func(col string) bool {
			value, ok := patch[col].(string)
			return ok && strings.TrimSpace(value) == ""
		}) {
			continue
		}
		keys = append(keys, matchKey{key, false})
	}
	attrs := map[string]metadata.Attribute{}
	for _, a := range t.cat.Attributes(object) {
		attrs[schema.AttributeColumn(a.Key)] = a
	}
	keys = slices.DeleteFunc(keys, func(k matchKey) bool {
		return slices.ContainsFunc(k.Columns, func(col string) bool { return patch[col] == nil }) ||
			!exactOnly && slices.ContainsFunc(k.Fields, func(field string) bool { return !t.cat.FieldSetting(object, field, "/key").Visible })
	})
	if exactOnly && len(keys) == 0 {
		return nil, records.ErrInvalid
	}
	payload, err := json.Marshal(patch)
	if err != nil {
		return nil, err
	}
	hits := []records.DuplicateMatch{}
	for part := range slices.Chunk(keys, 32) {
		matches, err := t.findMatches(object, string(payload), excludeID, part, attrs, exactOnly)
		if err != nil {
			return nil, err
		}
		hits = append(hits, matches...)
	}
	return hits, nil
}

func (t *recordTx) isFreeText(object, field string) bool {
	typ := t.defs.Objects[object].Fields[field].Type
	return typ == "short_text" || typ == "long_text"
}

func (t *recordTx) findMatches(object, payload, excludeID string, keys []matchKey, attrs map[string]metadata.Attribute, exactOnly bool) ([]records.DuplicateMatch, error) {
	plan := t.baseSelection(object)
	row := addArg(&plan.args, payload)
	where := plan.from + " AND o." + schema.TrashColumn + " IS NULL"
	if excludeID != "" {
		where += " AND o.id<>" + addArg(&plan.args, excludeID)
	}
	var branches []string
	for i, key := range keys {
		args := plan.args
		conditions := where
		permitted := true
		for _, col := range key.Columns {
			if !metadata.QueryEnabled(t.defs.Objects[object].Fields[attrs[col].Field], "filter") {
				if exactOnly {
					return nil, records.ErrForbidden
				}
				permitted = false
				break
			}
			guard, err := t.visibleAt(object, attrs[col], plan.mask, &args)
			if errors.Is(err, records.ErrInvalid) && !exactOnly {
				permitted = false
				break
			}
			if err != nil {
				return nil, err
			}
			left, right := "o."+col, "c."+col
			if !key.unique && t.isFreeText(object, key.Fields[0]) {
				if _, hard := t.uniqueFields[object][key.Fields[0]]; hard {
					conditions += " AND " + left + "<>" + right
				}
				left = lowerQueryText("btrim(" + left + ")")
				right = lowerQueryText("btrim(" + right + ")")
			}
			conditions += " AND " + guarded(guard, left+"="+right)
		}
		if !permitted {
			continue
		}
		plan.args = args
		query := "SELECT " + strconv.Itoa(i) + " AS ordinal,o.id,COALESCE(l.version,1)" + plan.tables + " CROSS JOIN proposed c" + conditions
		// Bound each advisory field independently so a common name cannot crowd out another match.
		if !key.unique {
			query += " ORDER BY o.id LIMIT 50"
		}
		branches = append(branches, "("+query+")")
	}
	if len(branches) == 0 {
		return nil, nil
	}
	stmt := "WITH proposed AS MATERIALIZED (SELECT * FROM jsonb_populate_record(NULL::" + objectTable(object) + "," + row + "::jsonb)) SELECT * FROM (" + strings.Join(branches, " UNION ALL ") + ") hits ORDER BY ordinal,id"
	rows, err := t.Query(t.ctx, stmt, plan.args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var hits []records.DuplicateMatch
	for rows.Next() {
		var i int
		var h records.DuplicateMatch
		if err := rows.Scan(&i, &h.ID, &h.Version); err != nil {
			return nil, err
		}
		h.Fields, h.Unique = slices.Clone(keys[i].Fields), keys[i].unique
		hits = append(hits, h)
	}
	return hits, rows.Err()
}
