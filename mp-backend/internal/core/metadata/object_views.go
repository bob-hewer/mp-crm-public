package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"

	"mpcrm/internal/core/fieldtypes"
)

func objectFieldSetting(name string) bool {
	return name == "titleField" || scheduleTypes[name] != nil || name == "priorityField" || name == "kanbanField" || name == "kanbanTotalField"
}

// ObjectSettingFields resolves direct field references in one decoded source
// property. Preserve authored order and layer even when an override currently
// hides the factory value. Expressions have their own compiler bindings.
func ObjectSettingFields(name string, value any) []string {
	var fields []string
	add := func(item any) {
		if field, ok := item.(string); ok && field != "" {
			fields = append(fields, field)
		}
	}
	switch name {
	case "searchFields":
		list, _ := value.([]any)
		for _, item := range list {
			add(item)
		}
	case "taskFieldScopes":
		scopes, _ := value.(map[string]any)
		return slices.Sorted(maps.Keys(scopes))
	case "pipeline":
		graph, _ := value.(map[string]any)
		add(graph["field"])
		add(graph["selector"])
		add(graph["assignee"])
	default:
		if objectFieldSetting(name) {
			add(value)
		}
	}
	return fields
}

func (c *Catalog) canBindObjectField(object, setting, key, operation string) bool {
	f, ok := c.definitions.Objects[object].Fields[key]
	if !ok {
		return false
	}
	if setting == "searchFields" {
		if key == c.TitleField(object) || !QueryEnabled(f, "search") || !c.listedFieldAccess(object, key).Visible {
			return false
		}
		// Compound contacts have separate kind, value and label grants.
		// Only the value role participates in search.
		kind := "text"
		switch f.Type {
		case "short_text", "long_text", "email", "phone", "url", "contact", "auto_number",
			"multi_email", "multi_phone", "multi_url", "multi_contact":
		case "rich_text":
			kind = "json"
		default:
			return false
		}
		for _, a := range c.definitions.FieldTypes[f.Type].Attributes {
			if a.Role == "value" && a.Storage == "column" && a.Kind == kind {
				use := c.AttributeUse(object, key+a.Suffix)
				return use.Visible && use.Filterable
			}
		}
		return false
	}
	if setting == "titleField" {
		return canTitleObject(f, c.definitions.FieldTypes)
	}
	if scheduleTypes[setting] != nil {
		return scheduleCandidate(setting, f, false)
	}
	ft := c.definitions.FieldTypes[f.Type]
	if setting == "priorityField" {
		if f.Type != "enum" || c.OptionSource(object, key) != priorityCatalogID || ft.Collection || ft.Relation != "" || string(f.Settings["systemManaged"]) == "true" ||
			f.Settings["pipelineRole"] != nil || !c.AttributeUse(object, key).Visible {
			return false
		}
		var pipeline struct{ Field, Selector string }
		raw := c.definitions.Objects[object].Settings["pipeline"]
		return raw == nil || json.Unmarshal(raw, &pipeline) == nil && key != pipeline.Field && key != pipeline.Selector
	}
	if ft.Collection || ft.Relation != "" || f.IsCredential() || !QueryEnabled(f, "filter") {
		return false
	}
	var presentation struct{ List *bool }
	if raw := f.Settings["presentation"]; raw != nil && json.Unmarshal(raw, &presentation) == nil && presentation.List != nil && !*presentation.List {
		return false
	}
	for _, attr := range ft.Attributes {
		if attr.Role != "value" {
			continue
		}
		if setting == "kanbanField" {
			return f.Type == "enum"
		}
		kind := attr.Kind
		if kind == "result" {
			if calc, ok := c.Computation(object, key); ok {
				kind = calc.Program.Result
			}
		}
		switch kind {
		case "integer", "decimal":
			return operation == "" || operation == "count" || f.Type != "currency" || f.Settings["currency"] != nil
		case "date", "datetime":
			return operation == "" || operation == "count" || operation == "min" || operation == "max"
		case "text", "boolean", "uuid":
			return operation == "" || operation == "count"
		}
	}
	return false
}

// PriorityField returns a usable binding even when the object switch is off.
// The browser uses that information to suppress special priority placements.
func (c *Catalog) PriorityField(object string) string {
	var key string
	if json.Unmarshal(c.definitions.Objects[object].Settings["priorityField"], &key) != nil ||
		!c.canBindObjectField(object, "priorityField", key, "") {
		return ""
	}
	return key
}

func (c *Catalog) validateObjectViews(object string) error {
	settings := c.definitions.Objects[object].Settings
	if raw := settings["searchFields"]; raw != nil {
		var fields []string
		if err := json.Unmarshal(raw, &fields); err != nil {
			return err
		}
		for i, key := range fields {
			if !c.canBindObjectField(object, "searchFields", key, "") {
				return AtSourcePath(fmt.Sprintf("/settings/searchFields/%d", i), InvalidSetting("invalid_field", nil, fmt.Errorf("expected a searchable field other than the title")))
			}
		}
		index := c.recordFields[object]
		index.search = fields
		c.recordFields[object] = index
	}
	// A disabled priority may retain a former binding until it is enabled again.
	if string(settings["priorityEnabled"]) == "true" && c.PriorityField(object) == "" {
		return AtSourcePath("/settings/priorityField", InvalidSetting("invalid_field", nil, fmt.Errorf("priority requires a visible enum bound to the priority catalog outside the pipeline")))
	}
	if raw := settings["kanbanCreateInOptions"]; raw != nil {
		var columns []string
		var key string
		_ = json.Unmarshal(raw, &columns)
		if len(columns) > 0 && (json.Unmarshal(settings["kanbanField"], &key) != nil || c.definitions.Objects[object].Fields[key].Type != "enum") {
			return AtSourcePath("/settings/kanbanCreateInOptions", InvalidSetting("invalid_field", nil, fmt.Errorf("creation columns require an enum grouping field")))
		}
		// A referenced option can later be retired in its own catalog. Keep
		// the restriction in place even when no active choices match it.
		for i, column := range columns {
			if !fieldtypes.ValidOption(column) {
				return AtSourcePath(fmt.Sprintf("/settings/kanbanCreateInOptions/%d", i), InvalidSetting("invalid_option_key", nil, fmt.Errorf("invalid option key")))
			}
		}
	}
	var op string
	if raw := settings["kanbanTotalOperation"]; raw != nil {
		_ = json.Unmarshal(raw, &op)
	}
	if (op != "") != (settings["kanbanTotalField"] != nil) {
		return AtSourcePath("/settings/kanbanTotalOperation", InvalidSetting("invalid_field", nil, fmt.Errorf("a column total requires both a field and an operation")))
	}
	for _, setting := range []string{"kanbanField", "kanbanTotalField"} {
		if raw := settings[setting]; raw != nil {
			var key string
			if json.Unmarshal(raw, &key) != nil || !c.canBindObjectField(object, setting, key, op) {
				return AtSourcePath("/settings/"+setting, InvalidSetting("invalid_field", nil, fmt.Errorf("%s must name a compatible active field", setting)))
			}
		}
	}
	return nil
}
