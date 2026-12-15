package transfer

import (
	"encoding/json"
	"maps"
	"slices"
)

type relationTable struct {
	Columns []string       `json:"columns"`
	Widths  map[string]int `json:"widths,omitempty"`
}

type oldTableCatalog struct {
	MiniTableDefaults map[string]relationTable
	MiniTablePresets  map[string]relationTable
}

type oldRelationView struct {
	relationTable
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
			configured(view.CardFields) || configured(view.CalendarFields) || configured(view.Filters) ||
			configured(view.Sort) || configured(view.Colors) {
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
		if !ok && item.View != nil {
			source = item.View.relationTable
		}
		if source.Columns == nil {
			if len(source.Widths) != 0 {
				c.warn("legacy_placement")
			}
			continue
		}
		table := c.tableColumns(target, source)
		if len(table.Columns) > 0 || len(source.Columns) == 0 {
			tables[target] = table
		}
	}
	return tables
}

func (c *cardBuilder) tableColumns(target string, source relationTable) relationTable {
	column := func(raw string) string {
		key := c.fieldKey(target, raw)
		if key == "" {
			return ""
		}
		field, kind, _ := c.cat.RecordField(target, key)
		if field.Type == "rich_text" || kind.Component == "rich_text" {
			c.warn("legacy_placement")
			return ""
		}
		return key
	}
	result := relationTable{Columns: []string{}, Widths: map[string]int{}}
	for _, raw := range source.Columns {
		key := column(raw)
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
		key, width := column(raw), source.Widths[raw]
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
