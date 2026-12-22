package expressions

import (
	"encoding/json"
	"maps"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Bind the column to its field, never to an individual view or a catalog
// shared by other fields with unrelated record types.
type ColumnPlan map[string]map[string]map[string]ColumnConditions

type ColumnConditions struct {
	Entry, Exit     *Predicate
	DisabledTargets map[string]bool
}

func BindColumn(c *metadata.Catalog, object string, source records.ColumnRules, policy records.KanbanCapabilities) (ColumnConditions, error) {
	var result ColumnConditions
	if policy.Transitions && source.DisabledTargets != nil {
		var targets []string
		if err := json.Unmarshal(source.DisabledTargets, &targets); err != nil || targets == nil || len(targets) > 1000 {
			return ColumnConditions{}, records.ErrInvalid
		}
		result.DisabledTargets = make(map[string]bool, len(targets))
		for _, target := range targets {
			if target == "" || result.DisabledTargets[target] {
				return ColumnConditions{}, records.ErrInvalid
			}
			result.DisabledTargets[target] = true
		}
	}
	for _, item := range []struct {
		enabled bool
		raw     json.RawMessage
		target  **Predicate
	}{
		{policy.EntryConditions, source.Entry, &result.Entry},
		{policy.ExitConditions, source.Exit, &result.Exit},
	} {
		if !item.enabled || item.raw == nil {
			continue
		}
		var list []json.RawMessage
		if err := json.Unmarshal(item.raw, &list); err != nil || len(list) > 100 {
			return ColumnConditions{}, records.ErrInvalid
		}
		bound, err := bindPredicate(c, object, "", list, object == "Task")
		if err != nil {
			return ColumnConditions{}, err
		}
		*item.target = bound
	}
	return result, nil
}

func CompileColumns(c *metadata.Catalog, defs metadata.Definitions, policy records.KanbanCapabilities) (ColumnPlan, error) {
	result := ColumnPlan{}
	if !policy.EntryConditions && !policy.ExitConditions && !policy.Transitions {
		return result, nil
	}
	for _, object := range slices.Sorted(maps.Keys(defs.Objects)) {
		def := defs.Objects[object]
		if def.Inactive() || def.Settings["kanbanColumns"] == nil {
			continue
		}
		fields, err := compileColumns(c, object, def, policy)
		if err != nil {
			return nil, metadata.AtObjectSource(object, metadata.AtSourcePath("/settings/kanbanColumns", metadata.InvalidSetting("invalid_condition", nil, err)))
		}
		if len(fields) > 0 {
			result[object] = fields
		}
	}
	return result, nil
}

func compileColumns(c *metadata.Catalog, object string, def metadata.Object, policy records.KanbanCapabilities) (map[string]map[string]ColumnConditions, error) {
	var columns []struct {
		Field, Key string
		records.ColumnRules
	}
	if err := json.Unmarshal(def.Settings["kanbanColumns"], &columns); err != nil {
		return nil, err
	}
	var pipeline struct{ Field string }
	if raw := def.Settings["pipeline"]; raw != nil && json.Unmarshal(raw, &pipeline) != nil {
		return nil, records.ErrInvalid
	}
	fields := map[string]map[string]ColumnConditions{}
	for _, col := range columns {
		field, _, ok := c.RecordField(object, col.Field)
		if !ok || field.Type != "enum" || pipeline.Field == col.Field {
			return nil, records.ErrInvalid
		}
		if _, err := records.DecodeDraftValues(c, access.Principal{}, records.Ref{Object: object}, map[string]any{col.Field: col.Key}, false); err != nil {
			return nil, err
		}
		if fields[col.Field] == nil {
			fields[col.Field] = map[string]ColumnConditions{}
		}
		if _, duplicate := fields[col.Field][col.Key]; duplicate {
			return nil, records.ErrInvalid
		}
		conditions, err := BindColumn(c, object, col.ColumnRules, policy)
		if err != nil {
			return nil, err
		}
		for target := range conditions.DisabledTargets {
			if target == col.Key {
				return nil, records.ErrInvalid
			}
			if _, err := records.DecodeDraftValues(c, access.Principal{}, records.Ref{Object: object}, map[string]any{col.Field: target}, false); err != nil {
				return nil, err
			}
		}
		fields[col.Field][col.Key] = conditions
	}
	for field, options := range fields {
		maps.DeleteFunc(options, func(_ string, rules ColumnConditions) bool {
			return rules.Entry == nil && rules.Exit == nil && len(rules.DisabledTargets) == 0
		})
		if len(options) == 0 {
			delete(fields, field)
		}
	}
	return fields, nil
}
