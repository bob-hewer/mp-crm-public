package transfer

import (
	"cmp"
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/utils/jsonutil"
)

// V1 stored view mappings inside each object. In a workspace they are
// defaults for built-in tabs, below any personal column or calendar choices.
type originalMenuItem struct {
	Object, Folder string
	Order          int
}

func (b *presentationBuilder) objectViews(sections map[string][]byte, d *display) error {
	fallback := []originalMenuItem{}
	for _, key := range slices.Sorted(maps.Keys(sections)) {
		name, ok := strings.CutPrefix(key, "entity:")
		if !ok {
			continue
		}
		object := DestinationObject(name)
		row, err := sectionRows(sections, key)
		if err != nil {
			return SectionError("legacy_presentation")
		}
		ui := property(row, "ui")
		if len(ui) == 0 || !b.cat.HasRecordObject(object) {
			continue
		}
		if enabled, ok := ui["globalCalendar"].(bool); ok {
			if d.globalCalendar == nil {
				d.globalCalendar = map[string]bool{}
			}
			d.globalCalendar[object] = enabled
		}
		if source, ok := ui["recordOpening"]; ok {
			b.recordOpening(d, object, source)
		}
		if nav := property(ui, "navigation"); nav != nil && nav["visible"] != false {
			var entry originalMenuItem
			entry.Order = 100
			if json.Unmarshal(entityJSON(nav), &entry) != nil {
				return SectionError("legacy_presentation")
			}
			entry.Object = object
			fallback = append(fallback, entry)
		}
		views := property(ui, "recordViews")
		if table := property(views, "table"); table["coloring"] != nil {
			b.coloring(object, d.tab(object, "table"), "tableColors", property(table, "coloring"))
		}
		if src := property(views, "kanban"); src["enabled"] == true {
			if err := b.boardView(d, object, src); err != nil {
				return err
			}
		}
		if src := property(views, "calendar"); src["enabled"] == true {
			current := d.tab(object, "calendar")
			spec := b.calendarMapping(object, src)
			if spec["startField"] != "" {
				title := DestinationField(name, stringValue(row, "titleField"))
				if title == "" {
					title = "name"
				}
				if _, t, ok := b.cat.RecordField(object, title); ok && len(t.Attributes) == 1 && t.Attributes[0].Kind == "text" && t.Attributes[0].Suffix == "" && b.fieldKey(object, title) != "" {
					spec["titleField"] = title
				}
				current["calendar"] = spec
			}
			display, err := calendarDisplay(src)
			if err != nil {
				return err
			}
			current["display"] = display
		}
	}
	// The old generated menu grouped ordered entries into named sections.
	// A published menu, including an explicit empty one, takes precedence.
	if raw := sections["navigation"]; len(fallback) == 0 || raw != nil && strings.TrimSpace(string(raw)) != "null" {
		return nil
	}
	slices.SortStableFunc(fallback, func(a, b originalMenuItem) int { return cmp.Compare(a.Order, b.Order) })
	var groups []string
	byGroup := map[string][]menuEntry{}
	for _, entry := range fallback {
		if byGroup[entry.Folder] == nil {
			groups = append(groups, entry.Folder)
		}
		byGroup[entry.Folder] = append(byGroup[entry.Folder], menuEntry{ID: "object-" + entry.Object, Kind: "object", Object: entry.Object})
	}
	items := []menuEntry{}
	for _, group := range groups {
		if group != "" {
			items = append(items, menuEntry{Kind: "section", ID: menuID("section/" + group), Label: group})
		}
		items = append(items, byGroup[group]...)
	}
	return b.menu(entityJSON(items), d, nil)
}

// Only publish combinations that have a matching entry point and host.
// In particular an expanded panel stays under the workspace header, whereas
// a fullscreen dialog would cover the entire shell.
func (b *presentationBuilder) recordOpening(d *display, object string, raw any) {
	var contexts map[string]map[string]string
	if json.Unmarshal(entityJSON(raw), &contexts) != nil || contexts == nil {
		b.warn("legacy_ui_preference")
		return
	}
	modes := map[string]string{"standard_drawer": "panel", "full_drawer": "expanded", "standard_modal": "dialog"}
	policy := map[string]map[string]string{}
	for source, rules := range contexts {
		context := source
		canCreate := false
		switch source {
		case "table", "calendar", "direct":
			canCreate = true
		case "kanban":
			context, canCreate = "board", true
		case "taskList":
			if object != "Task" {
				b.warn("legacy_ui_preference")
				continue
			}
			canCreate = true
		case "relation", "search", "notification":
		default:
			b.warn("legacy_ui_preference")
			continue
		}
		converted := map[string]string{}
		for operation, rawMode := range rules {
			mode := modes[rawMode]
			if mode == "" || operation != "view" && !(canCreate && operation == "create") {
				b.warn("legacy_ui_preference")
				continue
			}
			converted[operation] = mode
		}
		// In v1 create inherited view only when no explicit create mode
		// was set. An unsupported explicit mode keeps the native default.
		if _, explicit := rules["create"]; canCreate && !explicit && converted["view"] != "" {
			converted["create"] = converted["view"]
		}
		if len(converted) > 0 {
			policy[context] = converted
		}
	}
	if len(policy) > 0 {
		d.workspace["recordOpening."+object] = entityJSON(policy)
	}
}

func (b *presentationBuilder) boardView(d *display, object string, src map[string]any) error {
	board := d.tab(object, "board")
	key := b.fieldKey(object, stringValue(src, "statusField"))
	if key == "" {
		return nil
	}
	choices, ok := b.boardOptions(object, key)
	if !ok || len(choices) > 31 {
		b.warn("legacy_view")
		return nil
	}
	board["groupBy"] = key
	if flag, ok := src["colorColumns"].(bool); ok {
		board["colorColumns"] = flag
	}
	if cols, ok := src["columnOptions"]; ok {
		var enabled []string
		if json.Unmarshal(entityJSON(cols), &enabled) != nil {
			return SectionError("legacy_presentation")
		}
		omitted := []string{}
		visible := []string{}
		for _, choice := range choices {
			if !slices.Contains(enabled, choice) {
				omitted = append(omitted, choice)
			} else {
				visible = append(visible, choice)
			}
		}
		if !slices.Equal(visible, enabled) {
			// The current board follows the field's enum order.
			b.warn("legacy_view")
		}
		board["hidden"] = omitted
	}
	if src["coloring"] != nil {
		b.coloring(object, board, "boardColors", property(src, "coloring"))
	}
	if options, _ := src["createInOptions"].([]any); len(options) > 0 || src["aggregate"] != nil {
		b.warn("legacy_view")
	}
	return nil
}

func (b *presentationBuilder) boardOptions(object, key string) ([]string, bool) {
	f, _, ok := b.cat.RecordField(object, key)
	if !ok || f.Type != "enum" || string(f.Settings["allowCustomOptions"]) == "true" {
		return nil, false
	}
	options, err := jsonutil.ParseValue(f.Settings["options"])
	values, _ := options.([]any)
	if err != nil || len(values) == 0 {
		return nil, false
	}
	keys := []string{}
	for _, raw := range values {
		k, _ := raw.(string)
		if item, ok := raw.(map[string]any); ok {
			k = stringValue(item, "key")
		}
		if k == "" {
			return nil, false
		}
		keys = append(keys, k)
	}
	return keys, true
}

func (b *presentationBuilder) colorField(object, old string) string {
	name := b.fieldKey(object, old)
	f, _, ok := b.cat.RecordField(object, name)
	if ok && f.Type == "enum" {
		var options []struct{ Color string }
		if json.Unmarshal(f.Settings["options"], &options) == nil {
			for _, choice := range options {
				if menuColor.MatchString(choice.Color) {
					return name
				}
			}
		}
	}
	b.warn("legacy_view")
	return ""
}

func (b *presentationBuilder) coloring(object string, tab map[string]any, name string, spec map[string]any) {
	if spec["mode"] == "field" {
		if key := b.colorField(object, stringValue(spec, "field")); key != "" {
			tab[name] = map[string]string{"mode": "field", "field": key}
		}
		return
	}
	b.warn("legacy_view")
}

func calendarDisplay(data map[string]any) (map[string]any, error) {
	var cal struct {
		DefaultView        string
		StartHour, EndHour int
	}
	cal.DefaultView, cal.StartHour, cal.EndHour = "week", 8, 24
	if json.Unmarshal(entityJSON(data), &cal) != nil || cal.StartHour < 0 || cal.EndHour > 24 || cal.StartHour >= cal.EndHour {
		return nil, SectionError("legacy_preference")
	}
	if cal.DefaultView == "list" {
		cal.DefaultView = "schedule"
	}
	if !slices.Contains([]string{"week", "month", "day", "schedule", "year"}, cal.DefaultView) {
		return nil, SectionError("legacy_preference")
	}
	return map[string]any{"period": cal.DefaultView, "startHour": cal.StartHour, "endHour": cal.EndHour}, nil
}

func (b *presentationBuilder) calendarMapping(object string, src map[string]any) map[string]string {
	spec := map[string]string{}
	for _, key := range []string{"startField", "endField"} {
		name := stringValue(src, key)
		if name == "" {
			continue
		}
		if field := b.fieldKey(object, name); field != "" {
			spec[key] = field
		}
	}
	if color := stringValue(src, "colorField"); color != "" {
		if key := b.colorField(object, color); key != "" {
			spec["colorField"] = key
		}
	}
	if cards, _ := src["cardFields"].([]any); len(cards) > 0 || src["coloring"] != nil || src["allDayField"] != nil || src["durationField"] != nil {
		b.warn("legacy_view")
	}
	return spec
}
