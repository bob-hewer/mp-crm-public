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
	b.relatedViews = map[string]oldRelatedViews{}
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
		views := property(ui, "recordViews")
		// V1 disabled unconfigured views. Keep this distinction from an
		// archive without the target definition, where availability is unknown.
		b.relatedViews[object] = oldRelatedViews{}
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
		if table := property(views, "table"); table["coloring"] != nil {
			// V1 list layouts override the earlier object-level rule even
			// when tableColoring is explicitly null. Do not convert an
			// inactive rule or warn about it.
			var list struct{ TableColoring json.RawMessage }
			if data := sections["layout:"+name+":list"]; data != nil && json.Unmarshal(data, &list) != nil {
				return SectionError("legacy_layout")
			}
			if list.TableColoring == nil {
				b.coloring(object, d.tab(object, "table"), "tableColors", property(table, "coloring"))
			}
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
				title := b.cat.TitleField(object)
				if _, t, ok := b.tableField(object, title); ok && !t.Collection && len(t.Attributes) == 1 && t.Attributes[0].Kind == "text" && t.Attributes[0].Suffix == "" {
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
	// Several source objects can share a destination. Offer only mappings
	// that actually survived conversion into the published tabs.
	for object := range b.relatedViews {
		tabs := d.tabs[object]
		b.relatedViews[object] = oldRelatedViews{
			kanban:   tabs["board"]["groupBy"] != nil,
			calendar: tabs["calendar"]["calendar"] != nil,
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
		b.WarnAt("legacy_record_opening", WarningLocation{Object: object, Section: "settings", Setting: "recordOpening"})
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
			// The v1 editor offered this option on every object, but only
			// the tasks workspace read it, always from the Task definition.
			if object != "Task" {
				continue
			}
			canCreate = true
		case "relation", "search", "notification":
		default:
			b.WarnAt("legacy_record_opening", WarningLocation{Object: object, Section: "settings", Setting: source})
			continue
		}
		converted := map[string]string{}
		for operation, rawMode := range rules {
			mode := modes[rawMode]
			if mode == "" || operation != "view" && !(canCreate && operation == "create") {
				b.WarnAt("legacy_record_opening", WarningLocation{Object: object, Section: "settings", Setting: source + "." + operation})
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
	key := viewFieldKey(object, stringValue(src, "statusField"))
	choices, ok := b.boardOptions(object, key)
	if !ok {
		b.WarnAt("legacy_board_group", WarningLocation{Object: object, Section: "kanban", Field: stringValue(src, "statusField"), Setting: "statusField"})
		return nil
	}
	board := d.tab(object, "board")
	board["groupBy"] = key
	if flag, ok := src["colorColumns"].(bool); ok {
		board["colorColumns"] = flag
	}
	visible := choices
	taskOutcome := object == "Task" && src["statusField"] == "taskOutcome"
	if taskOutcome {
		d.taskOutcomeBoard = true
	}
	if cols := src["columnOptions"]; cols != nil {
		if options, ok := cols.([]any); ok && taskOutcome {
			if translated, valid := taskOutcomeOptions(options); valid {
				cols = translated
			} else {
				b.WarnAt("legacy_board_columns", WarningLocation{Object: object, Section: "kanban", Field: "taskOutcome", Setting: "columnOptions"})
				cols = choices
			}
		}
		var enabled []string
		if json.Unmarshal(entityJSON(cols), &enabled) != nil {
			return SectionError("legacy_presentation")
		}
		omitted := []string{}
		visible = []string{}
		for _, choice := range choices {
			if !slices.Contains(enabled, choice) {
				omitted = append(omitted, choice)
			} else {
				visible = append(visible, choice)
			}
		}
		// Keep the source order independent of the pipeline and option order.
		// An unknown or repeated key cannot create a second column.
		ordered := make([]string, 0, len(visible))
		for _, column := range enabled {
			if slices.Contains(visible, column) && !slices.Contains(ordered, column) {
				ordered = append(ordered, column)
			}
		}
		if len(ordered) != len(enabled) {
			b.WarnAt("legacy_board_columns", WarningLocation{Object: object, Section: "kanban", Field: stringValue(src, "statusField"), Setting: "columnOptions"})
		}
		if !slices.Equal(visible, ordered) {
			board["laneOrder"] = ordered
		}
		board["hidden"] = omitted
	}
	if src["coloring"] != nil {
		b.coloring(object, board, "boardColors", property(src, "coloring"))
	}
	if options, _ := src["createInOptions"].([]any); len(options) > 0 {
		if taskOutcome {
			options, _ = taskOutcomeOptions(options)
		}
		var create []string
		for _, column := range choices {
			if slices.Contains(options, any(column)) {
				create = append(create, column)
			}
		}
		if len(create) != len(options) || len(create) == 0 {
			b.WarnAt("legacy_board_create", WarningLocation{Object: object, Section: "kanban", Field: stringValue(src, "statusField"), Setting: "createInOptions"})
		}
		if len(create) != 0 {
			board["createInOptions"] = create
		}
	}
	if aggregate := property(src, "aggregate"); aggregate["enabled"] != false && stringValue(aggregate, "field") != "" {
		field := viewFieldKey(object, stringValue(aggregate, "field"))
		op := stringValue(aggregate, "operation")
		if attr, _ := b.aggregateField(object, field, op); attr != "" {
			board["boardTotal"] = map[string]string{"field": field, "op": op}
		} else {
			b.WarnAt("legacy_board_aggregate", WarningLocation{Object: object, Section: "kanban", Field: field, Setting: "aggregate"})
		}
	}
	return nil
}

// Boards store the logical field for the settings editor. A dashboard
// addresses the value attribute directly, including fixed currency amounts.
func (b *presentationBuilder) aggregateField(object, key, op string) (string, bool) {
	field, kind, ok := b.listField(object, key)
	if !ok || kind.Collection || kind.Relation != "" || !slices.Contains([]string{"count", "sum", "avg", "min", "max"}, op) {
		return "", false
	}
	for _, attr := range kind.Attributes {
		if attr.Role != "value" {
			continue
		}
		name := key + attr.Suffix
		if use := b.cat.AttributeUse(object, name); !use.Visible || !use.Filterable {
			continue
		}
		switch attr.Kind {
		case "integer", "decimal":
			if op == "count" || field.Type != "currency" || field.Settings["currency"] != nil {
				return name, false
			}
		case "date", "datetime":
			if op == "min" || op == "max" || op == "count" {
				return name, op != "count"
			}
		case "text", "boolean", "uuid":
			if op == "count" {
				return name, false
			}
		}
	}
	return "", false
}

func (b *presentationBuilder) boardOptions(object, key string) ([]string, bool) {
	f, _, ok := b.listField(object, key)
	if !ok || b.tableAttribute(object, key, false) == "" {
		return nil, false
	}
	if f.Type != "enum" {
		return nil, false
	}
	options, err := jsonutil.ParseValue(f.Settings["options"])
	values, _ := options.([]any)
	if err != nil || values == nil {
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

func (b *presentationBuilder) colorField(object, old, section string) string {
	name := viewFieldKey(object, old)
	f, _, ok := b.listField(object, name)
	if ok && f.Type == "enum" {
		options, _ := jsonutil.ParseValue(f.Settings["options"])
		values, _ := options.([]any)
		for _, raw := range values {
			choice, _ := raw.(map[string]any)
			if menuColor.MatchString(stringValue(choice, "color")) {
				return name
			}
		}
	}
	b.WarnAt("legacy_view_color", WarningLocation{Object: object, Section: section, Field: old, Setting: "colorField"})
	return ""
}

func (b *presentationBuilder) coloringField(object, section string, spec map[string]any) string {
	if spec["enabled"] == false {
		return ""
	}
	switch spec["mode"] {
	case nil, "", "none":
		return ""
	case "field":
		return b.colorField(object, stringValue(spec, "field"), section)
	case "conditions":
		if rules, _ := spec["rules"].([]any); len(rules) == 0 {
			return ""
		}
	}
	b.WarnAt("legacy_view_color", WarningLocation{Object: object, Section: section, Setting: "coloring"})
	return ""
}

func (b *presentationBuilder) coloring(object string, tab map[string]any, name string, spec map[string]any) {
	section := "table"
	if name == "boardColors" {
		section = "kanban"
	}
	if key := b.coloringField(object, section, spec); key != "" {
		tab[name] = map[string]string{"mode": "field", "field": key}
	}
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
	startKind := ""
	for _, key := range []string{"startField", "endField"} {
		name := stringValue(src, key)
		if name == "" && key == "endField" {
			continue
		}
		field := b.tableAttribute(object, name, key == "startField")
		_, kind, ok := b.tableField(object, field)
		if !ok || kind.Collection || len(kind.Attributes) != 1 ||
			kind.Attributes[0].Kind != "date" && kind.Attributes[0].Kind != "datetime" ||
			key == "endField" && (field == spec["startField"] || kind.Attributes[0].Kind != startKind) {
			b.WarnAt("legacy_calendar_mapping", WarningLocation{Object: object, Section: "calendar", Field: name, Setting: key})
			continue
		}
		if key == "startField" {
			startKind = kind.Attributes[0].Kind
		}
		spec[key] = field
	}
	// The v1 renderer used the old color field only without a coloring rule.
	if coloring := property(src, "coloring"); len(coloring) > 0 {
		if key := b.coloringField(object, "calendar", coloring); key != "" {
			spec["colorField"] = key
		}
	} else if color := stringValue(src, "colorField"); color != "" {
		if key := b.colorField(object, color, "calendar"); key != "" {
			spec["colorField"] = key
		}
	}
	if cards, _ := src["cardFields"].([]any); len(cards) > 0 {
		b.WarnAt("legacy_calendar_mapping", WarningLocation{Object: object, Section: "calendar", Setting: "cardFields"})
	}
	for _, key := range []string{"allDayField", "durationField"} {
		if field := stringValue(src, key); field != "" {
			name := b.tableAttribute(object, field, false)
			_, ft, ok := b.tableField(object, name)
			want := "boolean"
			if key == "durationField" {
				want = "integer"
			}
			if startKind == "datetime" && ok && !ft.Collection && len(ft.Attributes) == 1 && ft.Attributes[0].Kind == want {
				spec[key] = name
				continue
			}
			b.WarnAt("legacy_calendar_mapping", WarningLocation{Object: object, Section: "calendar", Field: field, Setting: key})
		}
	}
	return spec
}
