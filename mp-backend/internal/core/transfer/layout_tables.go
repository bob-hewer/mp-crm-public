package transfer

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"github.com/gofrs/uuid/v5"

	"mpcrm/internal/core/access"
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
	Preference      string              `json:"preference,omitempty"`
	ExpandedColumns []string            `json:"expandedColumns,omitzero"`
	ExpandedWidths  map[string]int      `json:"expandedWidths,omitzero"`
	Views           []string            `json:"views,omitempty"`
	BoardFields     []string            `json:"boardFields,omitzero"`
	CalendarFields  []string            `json:"calendarFields,omitzero"`
	Filter          json.RawMessage     `json:"filter,omitempty"`
	Sort            []records.QuerySort `json:"sort,omitempty"`
}

type oldTableCatalog struct {
	MiniTableDefaults map[string]tableColumns
	MiniTablePresets  map[string]tableColumns
}

type relationScope struct{ object, widget, target string }

type personalTable struct {
	display  *display
	settings expandedDefaults
}

type expandedDefaults struct {
	tableColumns
	ColumnOrder []string
	used        bool
}

// Read the shared and personal layers before converting the layouts. The
// widget supplies the eligible fields when its target is resolved.
func (b *presentationBuilder) readRelatedTables(object string, settings map[string]any, personal *display) {
	for id, item := range property(settings, "relatedTables") {
		widget, target, ok := strings.Cut(id, ":")
		var defaults expandedDefaults
		if !ok || widget == "" || target == "" || json.Unmarshal(entityJSON(item), &defaults) != nil {
			code := "legacy_relation_view"
			if personal != nil {
				code = "legacy_relation_personal"
			}
			b.WarnAt(code, WarningLocation{Object: object, Section: "detail", Setting: "relatedTables"})
			continue
		}
		if defaults.Columns == nil && len(defaults.ColumnOrder) == 0 && len(defaults.Widths) == 0 {
			continue
		}
		scope := relationScope{object, widget, DestinationObject(target)}
		if personal == nil {
			b.relatedDefaults[scope] = &defaults
		} else {
			b.personalTables[scope] = append(b.personalTables[scope], personalTable{personal, defaults})
		}
	}
}

// A stable widget reference connects a private document to both card
// variants. The layout carries neither an account ID nor its preferences.
func (c *cardBuilder) expandedTable(target, widget string, table *relationTable, base, settings tableColumns) tableColumns {
	scope := relationScope{c.object, widget, target}
	defaults := c.relatedDefaults[scope]
	if widget != "" {
		table.Preference = uuid.NewV5(uuid.NamespaceURL, "mpcrm/relatedTable/"+c.object+"/"+widget+"/"+target).String()
		// Process a private document only once even when both card
		// variants reference the same widget and target.
		for _, entry := range c.personalTables[scope] {
			override := entry.settings
			selectColumns := override.Columns != nil || len(override.ColumnOrder) > 0
			if defaults != nil && selectColumns {
				if override.Columns == nil {
					override.Columns = defaults.Columns
				}
				if override.ColumnOrder == nil {
					override.ColumnOrder = defaults.ColumnOrder
				}
			}
			// Store only personal widths. Inherited sizes follow the shared
			// layout, and a resize alone must not freeze the column list.
			var source tableColumns
			if selectColumns {
				source.Columns = settings.Columns
			}
			converted := c.resolveExpanded(target, source, override)
			if converted.Columns != nil || len(converted.Widths) > 0 {
				entry.display.workspace["relatedTable."+table.Preference] = entityJSON(converted)
			}
		}
		delete(c.personalTables, scope)
	}
	if defaults == nil {
		return base
	}
	defaults.used = true
	return c.resolveExpanded(target, settings, *defaults)
}

func (c *cardBuilder) resolveExpanded(target string, settings tableColumns, defaults expandedDefaults) tableColumns {
	source := settings
	if defaults.Columns != nil {
		source.Columns = slices.Clone(defaults.Columns)
		if settings.Columns != nil {
			source.Columns = slices.DeleteFunc(source.Columns, func(key string) bool {
				return !strings.Contains(key, ".") && !slices.Contains(settings.Columns, key)
			})
		}
	}
	if len(defaults.ColumnOrder) > 0 {
		order := defaults.ColumnOrder
		if source.Columns == nil {
			// A saved order does not select every field in the new catalog.
			// Resolve old keys first (for example Task.dueAt became deadline).
			// A hidden field can trigger a warning only when explicitly named.
			order = nil
			for _, raw := range defaults.ColumnOrder {
				if key, warning := c.tableColumn(target, raw); key != "" {
					order = append(order, key)
				} else {
					c.WarnAt(warning, WarningLocation{Object: target, Field: raw, Section: c.kind, Setting: "columnOrder"})
				}
			}
			fields, _ := c.cat.RecordFields(target)
			for _, key := range fields {
				if column, _ := c.tableColumn(target, key); column != "" {
					source.Columns = append(source.Columns, key)
				}
			}
		}
		remaining := make(map[string]bool, len(source.Columns))
		for _, key := range source.Columns {
			remaining[key] = true
		}
		ordered := []string{}
		for _, key := range slices.Concat(order, source.Columns) {
			if remaining[key] {
				ordered = append(ordered, key)
				delete(remaining, key)
			}
		}
		source.Columns = ordered
	}
	source.Widths = map[string]int{}
	maps.Copy(source.Widths, settings.Widths)
	maps.Copy(source.Widths, defaults.Widths)
	return c.tableColumns(target, source)
}

type oldRelationView struct {
	tableColumns
	AllowAdd *bool
	Views    []string

	CardFields, CalendarFields, Filters, Sort, Colors json.RawMessage
}

type oldRelatedViews struct{ kanban, calendar bool }

// V1 always rendered a table inline. In the expanded widget the table
// was optional and the configured order determined the first fallback.
func (c *cardBuilder) relatedModes(target, name string, item oldWidget) []string {
	requested := item.View.Views
	if !slices.Contains(requested, "kanban") && !slices.Contains(requested, "calendar") {
		return nil
	}
	binding, exists := c.cat.RelationBinding(c.object, name)
	if exists && binding.InverseField == "" && !factoryObject(c.source) {
		return nil
	}
	enabled, known := c.relatedViews[target]
	if !exists || !known {
		c.warnLayout("legacy_relation_view", item.Field, "view")
		return nil
	}
	var modes []string
	for _, mode := range requested {
		available := mode == "table" || mode == "kanban" && enabled.kanban || mode == "calendar" && enabled.calendar
		if available && !slices.Contains(modes, mode) {
			modes = append(modes, mode)
		}
	}
	if len(modes) == 1 && modes[0] == "table" {
		return nil
	}
	return modes
}

func (c *cardBuilder) expandedViews(target, name string, item oldWidget, table *relationTable) {
	table.Views = c.relatedModes(target, name, item)
	if len(table.Views) == 0 {
		return
	}
	view := item.View
	fieldsFor := func(keys []string, mode, setting string) []string {
		fields := c.fieldList(target, keys, mode)
		if len(fields) > 1000 {
			c.warnLayout("legacy_placement_limit", item.Field, setting)
			return fields[:1000]
		}
		return fields
	}
	// A present, empty list enables the view with just the title. The
	// target's published board and calendar own their respective mappings.
	var cards []string
	if len(view.CardFields) != 0 && string(view.CardFields) != "null" {
		if json.Unmarshal(view.CardFields, &cards) != nil {
			c.warnLayout("legacy_relation_view", item.Field, "cardFields")
			cards = nil
		}
	}
	if cards == nil {
		fields, _ := c.cat.RecordFields(target)
		for _, key := range fields {
			if _, kind, ok := c.listField(target, key); ok && kind.Relation == "" {
				cards = append(cards, key)
				if len(cards) == 5 {
					break
				}
			}
		}
	}
	if slices.Contains(table.Views, "kanban") {
		table.BoardFields = fieldsFor(cards, "kanban", "cardFields")
	}
	if slices.Contains(table.Views, "calendar") {
		var fields []string
		if len(view.CalendarFields) != 0 && string(view.CalendarFields) != "null" {
			if json.Unmarshal(view.CalendarFields, &fields) != nil {
				c.warnLayout("legacy_relation_view", item.Field, "calendarFields")
				fields = nil
			}
		}
		if fields == nil {
			for _, key := range cards {
				if !strings.Contains(key, ".") {
					fields = append(fields, key)
				}
			}
		}
		table.CalendarFields = fieldsFor(fields, "calendar", "calendarFields")
	}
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
			c.warnLayout("legacy_relation_view", item.Field, "display")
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
		for _, mode := range view.Views {
			if mode != "table" && mode != "kanban" && mode != "calendar" {
				c.warnLayout("legacy_relation_view", item.Field, "view")
			}
		}
		if len(view.Views) == 0 && (configured(view.CardFields) || configured(view.CalendarFields)) ||
			settings.RelationView != "table" && (len(view.Columns) > 0 || len(view.Widths) > 0) {
			c.warnLayout("legacy_relation_view", item.Field, "view")
		}
		if configured(view.Colors) {
			c.warnLayout("legacy_view_color", item.Field, "colors")
		}
		if settings.RelationView != "table" {
			for _, target := range c.cat.RelationTargets(c.object, name) {
				for _, mode := range c.relatedModes(target, name, item) {
					if mode != "table" {
						c.warnLayout("legacy_relation_view", item.Field, mode)
					}
				}
			}
			if configured(view.Filters) {
				c.warnLayout("legacy_relation_filter", item.Field, "filters")
			}
			if configured(view.Sort) {
				c.warnLayout("legacy_relation_sort", item.Field, "sort")
			}
		}
	}
	if settings.RelationView == "table" {
		settings.Tables = c.relationTables(name, item)
	} else if item.MiniTable != nil {
		for _, id := range item.MiniTable.Presets {
			if id != "" {
				c.warnLayout("legacy_relation_preset", item.Field, "presets")
				break
			}
		}
	}
}

func (c *cardBuilder) relationTables(name string, item oldWidget) map[string]relationTable {
	targets := c.cat.RelationTargets(c.object, name)
	presets := map[string]string{}
	if item.MiniTable != nil {
		for _, raw := range slices.Sorted(maps.Keys(item.MiniTable.Presets)) {
			target := DestinationObject(raw)
			if item.MiniTable.Presets[raw] == "" {
				continue
			}
			if !slices.Contains(targets, target) || presets[target] != "" {
				c.warnLayout("legacy_relation_preset", item.Field, "presets")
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
				c.warnLayout("legacy_relation_preset", item.Field, "presets")
			}
		}
		var table relationTable
		if ok {
			table.tableColumns = c.tableColumns(target, source)
		}
		if view := item.View; view != nil {
			// A preset controls the embedded table. The widget's own view
			// controls the expanded table and both share the row selection.
			base := c.tableColumns(target, view.tableColumns)
			if !ok {
				table.tableColumns = base
			}
			expanded := c.expandedTable(target, item.ID, &table, base, view.tableColumns)
			if expanded.Columns != nil && (table.Columns == nil || !slices.Equal(expanded.Columns, table.Columns)) {
				table.ExpandedColumns = expanded.Columns
			}
			if (expanded.Columns != nil || view.Widths != nil || len(expanded.Widths) > 0) && !maps.Equal(expanded.Widths, table.Widths) {
				// An explicit empty map resets widths inherited from the mini table.
				table.ExpandedWidths = expanded.Widths
			}
			c.tableQuery(target, item.Field, view, &table)
			c.expandedViews(target, name, item, &table)
		}
		if table.Preference != "" || table.Columns != nil || len(table.Widths) != 0 || table.ExpandedColumns != nil || table.ExpandedWidths != nil ||
			table.BoardFields != nil || table.CalendarFields != nil || table.Filter != nil || table.Sort != nil {
			tables[target] = table
		}
	}
	return tables
}

func (c *presentationBuilder) tableField(object, key string) (metadata.Field, metadata.FieldType, bool) {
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

// Board dimensions, dashboard widgets and published list columns share
// the list projection. A field may still be readable on a detail card.
func (b *presentationBuilder) listField(object, key string) (metadata.Field, metadata.FieldType, bool) {
	field, kind, ok := b.tableField(object, key)
	var flags struct{ List *bool }
	if raw := field.Settings["presentation"]; raw != nil && (json.Unmarshal(raw, &flags) != nil || flags.List != nil && !*flags.List) {
		return field, kind, false
	}
	return field, kind, ok
}

func (b *presentationBuilder) listColumn(object, raw, section string) string {
	key := viewFieldKey(object, raw)
	if field, _, visible := b.listField(object, key); !visible {
		if section == "list" && b.hiddenTagMembership(object, key, field) {
			return ""
		}
		setting := "columns"
		if section == "kanban" {
			setting = "fields"
		}
		b.WarnAt(b.placementWarning(object, raw), WarningLocation{Object: object, Field: raw, Section: section, Setting: setting})
		return ""
	}
	return key
}

// V1 added a managed relation to the tag catalog to ordinary objects.
// The default list contained its key, but the client never drew a column.
func (b *presentationBuilder) hiddenTagMembership(object, key string, field metadata.Field) bool {
	if key != "tags" && !strings.HasPrefix(key, "crmTags") {
		return false
	}
	link, ok := b.cat.RelationBinding(object, key)
	if !ok || link.TargetObject != "Tag" || link.InverseField != "" || link.OwnerCardinality != "many" {
		return false
	}
	var flags struct{ List, LayoutEditor *bool }
	return json.Unmarshal(field.Settings["presentation"], &flags) == nil &&
		flags.List != nil && !*flags.List && flags.LayoutEditor != nil && !*flags.LayoutEditor
}

// Legacy display paths start at the member object. They cross exactly one
// non-polymorphic to-one relation and end at a readable non-relation field.
func (c *cardBuilder) tableColumn(target, raw string) (column, warning string) {
	link, child, related := strings.Cut(raw, ".")
	prefix := ""
	if related {
		link = viewFieldKey(target, link)
		_, kind, readable := c.tableField(target, link)
		_, object, ok := c.cat.DisplayLink(target, link)
		if !readable || kind.Relation != "one" || !ok || !c.cat.ObjectUse(object).Visible {
			return "", "legacy_placement_field"
		}
		target, raw, prefix = object, child, link+"."
	}
	key := viewFieldKey(target, raw)
	field, kind, ok := c.tableField(target, key)
	if !ok || field.Type == "rich_text" || kind.Component == "rich_text" || related && kind.Relation != "" {
		return "", c.placementWarning(target, raw)
	}
	if related && field.Settings["presentation"] != nil {
		var flags struct{ Detail, List *bool }
		if json.Unmarshal(field.Settings["presentation"], &flags) != nil ||
			flags.Detail != nil && !*flags.Detail && flags.List != nil && !*flags.List {
			return "", "legacy_placement_field"
		}
	}
	return prefix + key, ""
}

func (c *cardBuilder) tableColumns(target string, source tableColumns) tableColumns {
	result := tableColumns{Widths: map[string]int{}}
	warn := func(code, field, setting string) {
		c.WarnAt(code, WarningLocation{Object: target, Field: field, Section: c.kind, Setting: setting})
	}
	if source.Columns != nil && len(source.Columns) == 0 {
		result.Columns = []string{}
	}
	for _, raw := range source.Columns {
		key, warning := c.tableColumn(target, raw)
		if key == "" {
			warn(warning, raw, "columns")
			continue
		}
		if slices.Contains(result.Columns, key) {
			warn("legacy_placement_duplicate", raw, "columns")
			continue
		}
		if len(result.Columns) == 100 {
			warn("legacy_placement_limit", raw, "columns")
			break
		}
		result.Columns = append(result.Columns, key)
	}
	// A user can resize a column and hide it without resetting its width.
	for _, raw := range slices.Sorted(maps.Keys(source.Widths)) {
		key, warning := c.tableColumn(target, raw)
		if key == "" {
			warn(warning, raw, "widths")
			continue
		}
		width := source.Widths[raw]
		if width < 60 || width > 1600 {
			warn("legacy_placement_size", raw, "widths")
			continue
		}
		if result.Widths[key] != 0 {
			warn("legacy_placement_duplicate", raw, "widths")
			continue
		}
		if len(result.Widths) == 100 {
			warn("legacy_placement_limit", raw, "widths")
			break
		}
		result.Widths[key] = width
	}
	return result
}

// A legacy money field stored one amount in the configured currency. The
// destination uses separate attributes for the amount and its denomination.
func (c *presentationBuilder) tableAttribute(target, raw string, sort bool) string {
	key := viewFieldKey(target, raw)
	field, kind, readable := c.tableField(target, key)
	if !readable || kind.Relation != "" || sort && (kind.Collection || !metadata.QueryEnabled(field, "sort")) || !sort && !metadata.QueryEnabled(field, "filter") {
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

func (c *cardBuilder) tableQuery(target, relation string, view *oldRelationView, table *relationTable) {
	if configured(view.Filters) {
		if filter, ok := c.tableFilter(target, view.Filters); ok {
			table.Filter = filter
		} else {
			c.warnLayout("legacy_relation_filter", relation, "filters")
		}
	}
	if !configured(view.Sort) {
		return
	}
	sort, err := jsonutil.ParseObject(view.Sort)
	name, direction := c.tableAttribute(target, stringValue(sort, "field"), true), stringValue(sort, "direction")
	if err != nil || !entityKeys(sort, "field", "direction") || direction != "asc" && direction != "desc" || name == "" {
		c.warnLayout("legacy_relation_sort", relation, "sort")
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
	filter := viewFilter{presentationBuilder: c.presentationBuilder, object: target}
	return filter.convert(items)
}
