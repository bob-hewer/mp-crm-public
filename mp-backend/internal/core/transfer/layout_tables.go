package transfer

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

type tableColumns struct {
	Columns []string       `json:"columns,omitzero"`
	Widths  map[string]int `json:"widths,omitempty"`
}

type relationTable struct {
	tableColumns
	ExpandedColumns []string            `json:"expandedColumns,omitzero"`
	ExpandedWidths  map[string]int      `json:"expandedWidths,omitzero"`
	Filter          json.RawMessage     `json:"filter,omitempty"`
	Sort            []records.QuerySort `json:"sort,omitempty"`
}

type oldTableCatalog struct {
	MiniTableDefaults map[string]tableColumns
	MiniTablePresets  map[string]tableColumns
}

type oldRelationView struct {
	tableColumns
	AllowAdd *bool
	Views    []string

	CardFields, CalendarFields, Filters, Sort, Colors json.RawMessage
}

func (c *cardBuilder) relationPlacement(name string, item oldWidget, settings *cardPlacement) {
	display := ""
	if item.MiniTable != nil {
		display = item.MiniTable.Display
	}
	if item.Kind == "relation" {
		switch display {
		case "", "table":
			settings.RelationView = "table"
		case "tags":
			settings.RelationView = "tags"
		case "list":
			settings.RelationView = "rows"
		default:
			c.warn("legacy_widget")
			settings.RelationView = "rows"
		}
	} else if item.CollectionStyle == "chips" {
		settings.RelationView = "tags"
	} else if item.View != nil {
		settings.RelationView = "rows"
	}
	if view := item.View; view != nil {
		if view.AllowAdd != nil && !*view.AllowAdd {
			settings.AllowAdd = view.AllowAdd
		}
		if settings.RelationView != "table" || len(view.Views) > 0 && !slices.Equal(view.Views, []string{"table"}) ||
			configured(view.CardFields) || configured(view.CalendarFields) || configured(view.Colors) {
			c.warn("legacy_widget")
		}
	}
	if settings.RelationView == "table" {
		settings.Tables = c.relationTables(name, item)
	} else if item.MiniTable != nil && len(item.MiniTable.Presets) > 0 {
		c.warn("legacy_widget")
	}
}

func (c *cardBuilder) relationTables(name string, item oldWidget) map[string]relationTable {
	targets := c.cat.RelationTargets(c.object, name)
	presets := map[string]string{}
	if item.MiniTable != nil {
		for _, raw := range slices.Sorted(maps.Keys(item.MiniTable.Presets)) {
			target := DestinationObject(raw)
			if !slices.Contains(targets, target) || presets[target] != "" || item.MiniTable.Presets[raw] == "" {
				c.warn("legacy_widget")
				continue
			}
			presets[target] = item.MiniTable.Presets[raw]
		}
	}
	// Store the resolved columns for each placement, never a reference to
	// a legacy preset that may no longer exist after the import.
	tables := map[string]relationTable{}
	for _, target := range targets {
		catalog := c.tableCatalogs[target]
		source, ok := catalog.MiniTableDefaults[c.variant]
		if id := presets[target]; id != "" {
			if preset, found := catalog.MiniTablePresets[id]; found {
				source, ok = preset, true
			} else {
				c.warn("legacy_widget")
			}
		}
		var table relationTable
		if ok {
			table.tableColumns = c.tableColumns(target, source)
		}
		if view := item.View; view != nil {
			// A preset controls the embedded table. The widget's own view
			// controls the expanded table and both share the row selection.
			expanded := c.tableColumns(target, view.tableColumns)
			if !ok {
				table.tableColumns = expanded
			} else {
				if expanded.Columns != nil && (table.Columns == nil || !slices.Equal(expanded.Columns, table.Columns)) {
					table.ExpandedColumns = expanded.Columns
				}
				if (view.Columns != nil || view.Widths != nil) && !maps.Equal(expanded.Widths, table.Widths) {
					// An explicit empty map resets widths inherited from the mini table.
					table.ExpandedWidths = expanded.Widths
				}
			}
			c.tableQuery(target, view, &table)
		}
		if table.Columns != nil || len(table.Widths) != 0 || table.ExpandedColumns != nil || table.ExpandedWidths != nil || table.Filter != nil || table.Sort != nil {
			tables[target] = table
		}
	}
	return tables
}

func (c *cardBuilder) tableField(object, key string) (metadata.Field, metadata.FieldType, bool) {
	field, kind, ok := c.cat.RecordField(object, key)
	if !ok || field.Inactive() || !records.ReadableField(c.cat, access.Principal{}, object, key) {
		return field, kind, false
	}
	var api struct{ Read *bool }
	if raw := field.Settings["api"]; raw != nil {
		if json.Unmarshal(raw, &api) != nil || api.Read != nil && !*api.Read {
			return field, kind, false
		}
	}
	return field, kind, true
}

// Legacy display paths start at the member object. They cross exactly one
// non-polymorphic to-one relation and end at a readable non-relation field.
func (c *cardBuilder) tableColumn(target, raw string) string {
	link, child, related := strings.Cut(raw, ".")
	prefix := ""
	if related {
		link = DestinationField(target, link)
		_, kind, readable := c.tableField(target, link)
		_, object, ok := c.cat.DisplayLink(target, link)
		if !readable || kind.Relation != "one" || !ok || !c.cat.ObjectUse(object).Visible {
			return ""
		}
		target, raw, prefix = object, child, link+"."
	}
	key := c.fieldKey(target, raw)
	field, kind, ok := c.tableField(target, key)
	if !ok || field.Type == "rich_text" || kind.Component == "rich_text" || related && kind.Relation != "" {
		return ""
	}
	if related && field.Settings["presentation"] != nil {
		var flags struct{ Detail, List *bool }
		if json.Unmarshal(field.Settings["presentation"], &flags) != nil ||
			flags.Detail != nil && !*flags.Detail && flags.List != nil && !*flags.List {
			return ""
		}
	}
	return prefix + key
}

func (c *cardBuilder) tableColumns(target string, source tableColumns) tableColumns {
	result := tableColumns{Widths: map[string]int{}}
	if source.Columns != nil && len(source.Columns) == 0 {
		result.Columns = []string{}
	}
	for _, raw := range source.Columns {
		key := c.tableColumn(target, raw)
		if key == "" || slices.Contains(result.Columns, key) {
			c.warn("legacy_placement")
			continue
		}
		if len(result.Columns) == 100 {
			c.warn("legacy_placement")
			break
		}
		result.Columns = append(result.Columns, key)
	}
	// A user can resize a column and hide it without resetting its width.
	for _, raw := range slices.Sorted(maps.Keys(source.Widths)) {
		key, width := c.tableColumn(target, raw), source.Widths[raw]
		if key == "" || width < 60 || width > 1600 || result.Widths[key] != 0 {
			c.warn("legacy_placement")
			continue
		}
		if len(result.Widths) == 100 {
			c.warn("legacy_placement")
			break
		}
		result.Widths[key] = width
	}
	return result
}

// A legacy money field stored one amount in the configured currency. The
// destination uses separate attributes for the amount and its denomination.
func (c *cardBuilder) tableAttribute(target, raw string, sort bool) string {
	key := DestinationField(target, raw)
	field, kind, readable := c.tableField(target, key)
	if !readable || kind.Relation != "" || sort && (kind.Collection || !metadata.QueryEnabled(field, "sort")) {
		return ""
	}
	if field.Type == "currency" && field.Settings["currency"] != nil {
		key += "Value"
	} else if len(kind.Attributes) != 1 || kind.Attributes[0].Suffix != "" || kind.Attributes[0].Kind == "json" {
		return ""
	}
	if use := c.cat.AttributeUse(target, key); !use.Visible || !use.Filterable {
		return ""
	}
	return key
}

func (c *cardBuilder) tableQuery(target string, view *oldRelationView, table *relationTable) {
	if configured(view.Filters) {
		if filter, ok := c.tableFilter(target, view.Filters); ok {
			table.Filter = filter
		} else {
			c.warn("legacy_widget")
		}
	}
	if !configured(view.Sort) {
		return
	}
	sort, err := jsonutil.ParseObject(view.Sort)
	name, direction := c.tableAttribute(target, stringValue(sort, "field"), true), stringValue(sort, "direction")
	if err != nil || !entityKeys(sort, "field", "direction") || direction != "asc" && direction != "desc" || name == "" {
		c.warn("legacy_widget")
		return
	}
	table.Sort = []records.QuerySort{{Field: name, Desc: direction == "desc"}}
}

// Keep a condition tree intact. Dropping a single branch could reverse the
// meaning of a group. The query service still checks the reader's grants.
func (c *cardBuilder) tableFilter(target string, raw json.RawMessage) (json.RawMessage, bool) {
	value, err := jsonutil.ParseValue(raw)
	items, ok := value.([]any)
	if err != nil || !ok || len(items) > 20 {
		return nil, false
	}
	filter, ok := mappedConditions("and", items, func(key string) string { return c.tableAttribute(target, key, false) })
	if !ok || len(filter) == 0 {
		return nil, ok
	}
	if _, err := expressions.BindPredicate(c.cat, target, "", []json.RawMessage{filter}); err != nil {
		return nil, false
	}
	return filter, true
}
