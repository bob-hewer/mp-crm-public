package bulk

import (
	"context"
	"maps"
	"slices"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
)

// Resolve titles in batches, never by a single unscoped lookup. The old
// browser exported JSON arrays of labels for multi-relations. An ambiguous
// title or user login must be corrected before any row can be submitted.
func (plan *sheetPlan) resolveLinks(ctx context.Context, m SheetMapping, f records.FieldDescription, rows [][]string, values []map[string]any, reject func(int, string, string, map[string]any)) error {
	target := m.Target
	if target == "" {
		target = f.Targets[0]
	}
	labels := make([][]string, len(rows))
	distinct := map[string]bool{}
	for i, row := range rows {
		raw := row[m.Column]
		if raw == "" {
			continue
		}
		items := []any{raw}
		if f.Multiple {
			var ok bool
			items, ok = sheetArray(raw)
			if !ok || len(items) > 2048 {
				reject(i, m.Field, "invalid_reference_list", nil)
				continue
			}
		}
		for _, item := range items {
			label, ok := item.(string)
			if !ok || label == "" {
				reject(i, m.Field, "invalid_reference", nil)
				break
			}
			labels[i] = append(labels[i], label)
			distinct[label] = true
		}
	}
	matches := map[string]string{}
	for group := range slices.Chunk(slices.Sorted(maps.Keys(distinct)), records.MaxRequestRecords) {
		found, err := plan.db.MatchSheetLabels(ctx, plan.actor, target, group)
		if err != nil {
			return err
		}
		maps.Copy(matches, found)
	}
	poly := f.Relation == "parent" || f.Relation == "parents"
	for i, items := range labels {
		if rows[i][m.Column] == "" {
			continue
		}
		refs := make([]any, 0, len(items))
		for _, label := range items {
			id, ok := matches[label]
			if !ok {
				plan.preview.Matches.Missing++
				reject(i, m.Field, "missing_reference", nil)
				continue
			}
			if id == "" {
				plan.preview.Matches.Ambiguous++
				reject(i, m.Field, "ambiguous_reference", nil)
				continue
			}
			if !records.ValidID(id) {
				return jobs.ErrInvalid
			}
			plan.preview.Matches.Matched++
			if f.Multiple {
				ref := map[string]any{"id": id}
				if poly {
					ref["parentType"] = target
				}
				refs = append(refs, ref)
			} else {
				for _, a := range f.Attributes {
					switch a.Role {
					case "id":
						values[i][a.Key] = id
					case "type":
						values[i][a.Key] = target
					}
				}
			}
		}
		if f.Multiple {
			values[i][m.Field] = refs
		}
	}
	return nil
}
