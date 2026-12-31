package postgres

import (
	"context"
	"encoding/json"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/utils/jsonutil"
)

type archivePaths func(string, string) (string, string, bool)

func (uses archivePaths) dependency(object, path, kind, location string) error {
	target, key, hit := uses(object, path)
	if !hit {
		return nil
	}
	issue := metadata.InvalidSetting("archive_dependency", map[string]any{"kind": kind, "location": location}, metadata.ErrInvalidChange)
	return metadata.AtObjectSource(target, metadata.AtSourcePath(metadata.SourcePointer("fields", key), issue))
}

func (uses archivePaths) filter(object, location string, raw []byte) error {
	return uses.filterDependency(object, location, raw, "filter")
}

func (uses archivePaths) filterDependency(object, location string, raw []byte, kind string) error {
	root, err := expressions.Parse(raw, "")
	if err != nil || root == nil {
		return metadata.AtObjectSource(object, metadata.InvalidSetting("archive_dependency", map[string]any{"kind": kind, "location": location}, metadata.ErrInvalidChange))
	}
	var dependency error
	filterUses(root, func(path string) bool {
		dependency = uses.dependency(object, path, kind, location)
		return dependency != nil
	})
	return dependency
}

func (uses archivePaths) cleanTable(target, location string, table map[string]any) (bool, error) {
	if criteria, ok := table["filter"]; ok {
		raw, err := json.Marshal(criteria)
		if err != nil {
			return false, err
		}
		if err := uses.filter(target, location, raw); err != nil {
			return false, err
		}
	}
	sort, _ := table["sort"].([]any)
	for _, item := range sort {
		order, _ := item.(map[string]any)
		field, _ := order["field"].(string)
		if err := uses.dependency(target, field, "sort", location); err != nil {
			return false, err
		}
	}
	totals, _ := table["totals"].(map[string]any)
	for key := range totals {
		if err := uses.dependency(target, key, "total", location); err != nil {
			return false, err
		}
	}
	changed := false
	for _, key := range []string{"columns", "expandedColumns", "boardFields", "calendarFields"} {
		values, _ := table[key].([]any)
		next := slices.DeleteFunc(values, func(item any) bool {
			field, _ := item.(string)
			_, _, hit := uses(target, field)
			return hit
		})
		if len(next) != len(values) {
			table[key] = next
			changed = true
		}
	}
	for _, key := range []string{"widths", "expandedWidths"} {
		widths, _ := table[key].(map[string]any)
		for field := range widths {
			if _, _, hit := uses(target, field); hit {
				delete(widths, field)
				changed = true
			}
		}
	}
	return changed, nil
}

// Layout documents normally stay opaque to the server. Retiring a field
// rewrites only placements, preserving unrelated settings and numeric values.
func cleanLayoutFields(ctx context.Context, tx pgx.Tx, updates *pgx.Batch, uses archivePaths) error {
	rows, err := tx.Query(ctx, "SELECT object_key,layout_key,fields,content FROM "+layouts)
	if err != nil {
		return err
	}
	var object, key string
	var fields []string
	var raw []byte
	_, err = pgx.ForEachRow(rows, []any{&object, &key, &fields, &raw}, func() error {
		removed := func(path string) bool { _, _, hit := uses(object, path); return hit }
		doc, err := jsonutil.ParseValue(raw)
		tabs, ok := doc.([]any)
		if err != nil || !ok {
			if slices.ContainsFunc(fields, removed) {
				return metadata.AtObjectSource(object, metadata.InvalidSetting("archive_dependency", map[string]any{"kind": "layout", "location": key}, metadata.ErrInvalidChange))
			}
			return nil
		}
		changed := false
		remaining := map[string]bool{}
		for _, tab := range tabs {
			page, _ := tab.(map[string]any)
			groups, _ := page["groups"].([]any)
			for _, value := range groups {
				group, _ := value.(map[string]any)
				settings, _ := group["settings"].(map[string]any)
				for name, rawSetting := range settings {
					options, _ := rawSetting.(map[string]any)
					tables, _ := options["tables"].(map[string]any)
					for target, config := range tables {
						table, _ := config.(map[string]any)
						modified, err := uses.cleanTable(target, object+" · "+key+" · "+name+" → "+target, table)
						if err != nil {
							return err
						}
						changed = changed || modified
					}
				}
				rows, _ := group["rows"].([]any)
				keep := make([][]string, 0, len(rows))
				for _, row := range rows {
					items, _ := row.([]any)
					var kept []string
					for _, item := range items {
						name, _ := item.(string)
						if removed(name) {
							delete(settings, name)
							changed = true
							continue
						}
						field, _, _ := strings.Cut(name, ".")
						remaining[field] = true
						kept = append(kept, name)
					}
					if len(kept) > 0 {
						keep = append(keep, kept)
					}
				}
				if rows != nil {
					group["rows"] = keep
				}
			}
		}
		if changed {
			next, err := json.Marshal(tabs)
			if err != nil {
				return err
			}
			nextFields := slices.DeleteFunc(slices.Clone(fields), func(field string) bool { return !remaining[field] })
			updates.Queue("UPDATE "+layouts+" SET fields=$3,content=$4,version=DEFAULT WHERE object_key=$1 AND layout_key=$2", object, key, nextFields, next)
		}
		return nil
	})
	return err
}
