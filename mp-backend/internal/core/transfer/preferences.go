package transfer

import (
	"encoding/json"
	"maps"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

type display struct {
	user             string
	theme, workspace preferences.Values
	base             *display
	tabs             map[string]map[string]map[string]any
	globalCalendar   map[string]bool
	defaults         map[string]any
}

func newDisplay(user string) *display {
	return &display{user: user, theme: preferences.Values{}, workspace: preferences.Values{}, tabs: map[string]map[string]map[string]any{}}
}
func (d *display) tab(object, kind string) map[string]any {
	if d.tabs[object] == nil {
		d.tabs[object] = map[string]map[string]any{}
	}
	tabs := d.tabs[object]
	if tabs[kind] == nil {
		tabs[kind] = map[string]any{}
	}
	return tabs[kind]
}
func (b *presentationBuilder) addDisplay(d *display) error {
	for object, tabs := range d.tabs {
		d.workspace["recordViews."+object] = entityJSON(map[string]any{"tabs": tabs})
	}
	for _, entry := range []ImportedPreferences{{preferences.Theme, d.user, d.theme}, {preferences.Workspace, d.user, d.workspace}} {
		if len(entry.Values) == 0 {
			continue
		}
		if entry.Values.Validate() != nil {
			return SectionError("legacy_preference")
		}
		b.Preferences = append(b.Preferences, entry)
	}
	return nil
}

func (b *presentationBuilder) fieldList(object string, fields []string) []string {
	result := []string{}
	for _, name := range fields {
		key := b.fieldKey(object, name)
		if key != "" && !slices.Contains(result, key) {
			result = append(result, key)
		}
	}
	return result
}

var dayStart = regexp.MustCompile(`^([01][0-9]|2[0-3]):[0-5][0-9]$`)

// Personal snapshots predating named scopes copied factory values. Their
// reader ignored those copies so that installation overrides still won.
var snapshotDefaults = map[string]any{
	"theme": "system", "accentColor": "#2563eb", "density": "comfortable",
	"kanbanColumnWidth": json.Number("300"), "language": "ru", "timeZone": "UTC",
	"taskDayStart": "09:00", "sidebarCollapsed": false, "interfaceMode": "auto",
	"cardWidths":     map[string]any{"standard": json.Number("640"), "full": json.Number("1280")},
	"sidebarFolders": map[string]any{}, "records": map[string]any{},
	"calendar": map[string]any{"objects": []any{}, "defaultView": "week", "startHour": json.Number("8"), "endHour": json.Number("24"), "colorByObject": true},
}

func removeCopiedDefaults(raw, defaults map[string]any) {
	for key, baseline := range defaults {
		if nested := property(raw, key); nested != nil && property(defaults, key) != nil {
			removeCopiedDefaults(nested, property(defaults, key))
			if len(nested) == 0 {
				delete(raw, key)
			}
		} else if reflect.DeepEqual(raw[key], baseline) {
			delete(raw, key)
		}
	}
}

func preferenceOverrides(data []byte, personal bool) (map[string]any, error) {
	raw, err := jsonutil.ParseObject(data)
	if err != nil {
		return nil, SectionError("legacy_preference")
	}
	if scopes, ok := raw["scopes"]; ok {
		items, ok := scopes.(map[string]any)
		if !ok || len(raw) != 1 {
			return nil, SectionError("legacy_preference")
		}
		raw = map[string]any{}
		for _, scope := range slices.Sorted(maps.Keys(items)) {
			section, ok := items[scope].(map[string]any)
			if !ok {
				return nil, SectionError("legacy_preference")
			}
			raw = mergeOverrides(raw, section)
		}
	} else if personal {
		removeCopiedDefaults(raw, snapshotDefaults)
	}
	return raw, nil
}

// V1 stored sparse nested overrides. Combine only touched documents before
// converting them, so an unrelated personal setting stays inherited.
func mergeOverrides(base, overrides map[string]any) map[string]any {
	result := maps.Clone(base)
	for key, value := range overrides {
		if nested, ok := value.(map[string]any); ok && property(base, key) != nil {
			value = mergeOverrides(property(base, key), nested)
		}
		result[key] = value
	}
	return result
}

func (b *presentationBuilder) preferenceScope(d *display, source map[string]any) error {
	for key, value := range source {
		if d.base != nil && key != "records" && key != "cardWidths" {
			if nested, ok := value.(map[string]any); ok && property(d.base.defaults, key) != nil {
				value = mergeOverrides(property(d.base.defaults, key), nested)
			}
		}
		text, _ := value.(string)
		switch key {
		case "sidebarCollapsed":
			if _, ok := value.(bool); ok {
				d.workspace[key] = entityJSON(value)
				continue
			}
		case "cardWidths":
			var size struct{ Standard, Full *int }
			if json.Unmarshal(entityJSON(value), &size) != nil || size.Standard == nil && size.Full == nil {
				return SectionError("legacy_preference")
			}
			if size.Standard != nil {
				if *size.Standard < 640 || *size.Standard > 4096 {
					return SectionError("legacy_preference")
				}
				d.workspace["cardWidth"] = entityJSON(min(1280, *size.Standard))
			}
			if size.Full != nil && (*size.Full < 1280 || *size.Full > 8192) {
				return SectionError("legacy_preference")
			}
			if size.Standard != nil && *size.Standard > 1280 || size.Full != nil && *size.Full != 1280 {
				b.warn("legacy_ui_preference")
			}
			continue
		case "density":
			if text == "comfortable" {
				continue
			}
		case "dashboard":
			if err := b.dashboard(d, value); err != nil {
				return err
			}
			continue
		case "theme":
			if text == "dark" || text == "light" || text == "system" {
				d.theme["mode"] = entityJSON(text)
				continue
			}
		case "language":
			lang, _, _ := strings.Cut(text, "-")
			if lang == "ru" || lang == "en" {
				d.theme["locale"] = entityJSON(lang)
				continue
			}
		case "timeZone":
			if _, err := time.LoadLocation(text); text != "" && err == nil {
				d.workspace[key] = entityJSON(text)
				continue
			}
		case "taskDayStart":
			if dayStart.MatchString(text) {
				d.workspace[key] = entityJSON(text)
				continue
			}
		case "kanbanColumnWidth":
			if n, err := strconv.Atoi(string(entityJSON(value))); err == nil && n >= 240 && n <= 480 && n%20 == 0 {
				d.workspace[key] = entityJSON(n)
				continue
			}
		case "interfaceMode":
			if text == "auto" || text == "desktop" || text == "mobile" {
				d.workspace[key] = entityJSON(text)
				continue
			}
		case "sidebarFolders":
			var old map[string]bool
			if json.Unmarshal(entityJSON(value), &old) != nil {
				return SectionError("legacy_preference")
			}
			folders := map[string]bool{}
			for id, open := range old {
				folders[menuID(id)] = open
			}
			d.workspace[key] = entityJSON(folders)
			continue
		case "records":
			var items map[string]map[string]any
			if json.Unmarshal(entityJSON(value), &items) != nil {
				return SectionError("legacy_preference")
			}
			for original, settings := range items {
				object := DestinationObject(original)
				if !b.cat.HasRecordObject(object) {
					b.warn("legacy_ui_preference")
					continue
				}
				if d.base != nil {
					parent := property(property(d.base.defaults, "records"), original)
					if parent != nil {
						// Only columns and sort are composite tab settings.
						// Changing the view alone must not freeze the shared columns.
						inherited := map[string]any{}
						if settings["sort"] != nil {
							inherited["sort"] = parent["sort"]
						}
						if settings["columns"] != nil || settings["columnOrder"] != nil || settings["widths"] != nil {
							for _, key := range []string{"columns", "columnOrder", "widths"} {
								if parent[key] != nil {
									inherited[key] = parent[key]
								}
							}
						}
						settings = mergeOverrides(inherited, settings)
					}
				}
				b.recordOptions(d, object, settings)
			}
			continue
		case "notifications":
			var opts struct {
				Badge      *bool
				Categories map[string]struct {
					Popup bool `json:"popup"`
					Push  bool `json:"push"`
				}
			}
			if json.Unmarshal(entityJSON(value), &opts) != nil {
				return SectionError("legacy_preference")
			}
			next := map[string]any{}
			if opts.Badge != nil {
				next["badge"] = *opts.Badge
			}
			channels := map[string]any{}
			for group, v := range opts.Categories {
				switch group {
				case "favorites":
					channels["favorite"] = v
				case "reminders":
					channels["task_reminder"] = v
					channels["task_digest"] = v
				case "responsible":
					channels["task_assignment"] = v
				case "system":
					channels["mention"] = v
					channels["reply"] = v
				default:
					b.warn("legacy_ui_preference")
				}
			}
			next["categories"] = channels
			d.workspace[key] = entityJSON(next)
			continue
		case "accentColor":
			if strings.EqualFold(text, "#2563eb") {
				d.workspace[key] = entityJSON("blue")
				continue
			}
		case "calendar":
			if err := b.calendarOptions(d, entityJSON(value)); err != nil {
				return err
			}
			continue
		}
		b.warn("legacy_ui_preference")
	}
	return nil
}

func (b *presentationBuilder) calendarOptions(d *display, data []byte) error {
	var cal struct {
		ColorByObject *bool
		AllDayHeight  int
		Objects       []struct {
			ObjectKey string
			Mapping   map[string]any
		}
	}
	raw, err := jsonutil.ParseObject(data)
	if err != nil || json.Unmarshal(data, &cal) != nil {
		return SectionError("legacy_preference")
	}
	display, err := calendarDisplay(raw)
	if err != nil {
		return err
	}
	settings := map[string]any{"display": display}
	if cal.ColorByObject != nil {
		settings["colorByObject"] = *cal.ColorByObject
	}
	if cal.AllDayHeight != 0 {
		b.warn("legacy_ui_preference")
	}
	// Published choices are authoritative for both shared and personal
	// calendars. An explicit false also excludes personal mappings.
	base := d
	if d.base != nil {
		base = d.base
	}
	published := func(object string) map[string]string {
		spec, _ := base.tabs[object]["calendar"]["calendar"].(map[string]string)
		return spec
	}
	objects := map[string]map[string]string{}
	for object, enabled := range base.globalCalendar {
		if spec := published(object); enabled && spec != nil {
			objects[object] = spec
		}
	}
	for _, source := range cal.Objects {
		object := DestinationObject(source.ObjectKey)
		if _, fixed := base.globalCalendar[object]; fixed {
			continue
		}
		if !b.cat.HasRecordObject(object) {
			b.warn("legacy_ui_preference")
			continue
		}
		spec := published(object)
		if source.Mapping["enabled"] == true {
			custom := b.calendarMapping(object, source.Mapping)
			if title := spec["titleField"]; title != "" {
				custom["titleField"] = title
			}
			spec = custom
		}
		if spec["startField"] != "" {
			objects[object] = spec
		} else {
			b.warn("legacy_view")
		}
	}
	var hidden []string
	for object := range b.cat.RecordObjects() {
		if objects[object] == nil {
			hidden = append(hidden, object)
		}
	}
	if len(hidden) > 0 {
		slices.Sort(hidden)
		settings["hidden"] = hidden
	}
	if len(objects) > 0 {
		settings["objects"] = objects
	}
	d.workspace["calendar"] = entityJSON(settings)
	return nil
}

func (b *presentationBuilder) recordOptions(d *display, object string, raw map[string]any) {
	var src struct {
		Columns, ColumnOrder, KanbanFields, HiddenKanbanColumns []string
		Widths                                                  map[string]int
		Sort                                                    struct{ Field, Direction string }
		RowHeight, View                                         string
	}
	if json.Unmarshal(entityJSON(raw), &src) != nil {
		b.warn("legacy_ui_preference")
		return
	}
	if !entityKeys(raw, "columns", "columnOrder", "kanbanFields", "hiddenKanbanColumns", "widths", "sort", "rowHeight", "view") {
		b.warn("legacy_ui_preference")
	}
	table := d.tab(object, "table")
	if src.Columns != nil || src.ColumnOrder != nil || src.Widths != nil {
		keys := slices.Clone(src.ColumnOrder)
		keys = append(keys, src.Columns...)
		// A personal resize does not replace the published column order.
		widths := map[string]int{}
		defaults, _ := table["columns"].([]records.ViewColumn)
		if defaults == nil && d.base != nil {
			defaults, _ = d.base.tabs[object]["table"]["columns"].([]records.ViewColumn)
		}
		if src.Columns == nil {
			for _, col := range defaults {
				keys = append(keys, col.Field)
				widths[col.Field] = col.Width
			}
			if len(keys) == 0 {
				keys, _ = b.cat.RecordFields(object)
			}
		}
		var columns []records.ViewColumn
		seen := map[string]bool{}
		for _, old := range keys {
			if src.Columns != nil && !slices.Contains(src.Columns, old) {
				continue
			}
			name := b.fieldKey(object, old)
			if name == "" || seen[name] {
				continue
			}
			seen[name] = true
			width, explicit := src.Widths[old]
			if !explicit {
				width = widths[name]
			}
			if width != 0 && (width < 40 || width > 4096) {
				b.warn("legacy_ui_preference")
				width = 0
			}
			columns = append(columns, records.ViewColumn{Field: name, Width: width})
		}
		if len(columns) > 0 {
			table["columns"] = columns
		} else {
			b.warn("legacy_ui_preference")
		}
	}
	if src.KanbanFields != nil {
		d.tab(object, "board")["extra"] = b.fieldList(object, src.KanbanFields)
	}
	if src.HiddenKanbanColumns != nil {
		base := d
		if d.base != nil {
			base = d.base
		}
		// Personal choices operate within the published set of lanes.
		// V1 used a string sentinel for an empty status.
		omitted, _ := base.tabs[object]["board"]["hidden"].([]string)
		hidden := []any{}
		for _, key := range append(slices.Clone(omitted), src.HiddenKanbanColumns...) {
			var value any = key
			if key == "__null" {
				value = nil
			}
			if !slices.Contains(hidden, value) {
				hidden = append(hidden, value)
			}
		}
		d.tab(object, "board")["hidden"] = hidden
	}
	if lines := map[string]string{"small": "oneLine", "medium": "twoLines", "large": "fourLines"}[src.RowHeight]; lines != "" {
		table["lines"] = lines
	}
	if mode := map[string]string{"table": "table", "kanban": "board", "calendar": "calendar"}[src.View]; mode != "" {
		table["mode"] = mode
	}
	if src.Sort.Field != "" && b.fieldKey(object, src.Sort.Field) != "" {
		table["sort"] = []records.QuerySort{{Field: DestinationField(object, src.Sort.Field), Desc: src.Sort.Direction == "desc"}}
	}
}

type oldPreference struct {
	User                       string `json:"user_id"`
	Recipient                  string
	Object                     string `json:"object_id"`
	Record                     string `json:"record_id"`
	Task                       string `json:"task_id"`
	Assignee                   string
	Rank                       int64
	Values                     string `json:"values_json"`
	ID, Name, Conditions, Kind string
	Owner                      string `json:"owner_id"`
	Preset                     string `json:"preset_id"`
	Shared, Incremental        bool
	Created                    time.Time  `json:"created_at"`
	Read                       *time.Time `json:"read_at"`
	Dismissed                  *time.Time `json:"dismissed_at"`
	Payload                    struct{ ObjectKey, RecordID, TaskID string }
}

func (b *presentationBuilder) personal(data []byte, sections map[string][]byte, shared *display) error {
	var rows map[string]oldPreference
	if !parsePresentation(data, &rows) || rows == nil {
		return SectionError("legacy_preference")
	}
	bad := SectionError("legacy_preference")
	views := map[string]bool{}
	var tasks map[string]json.RawMessage
	for _, key := range slices.Sorted(maps.Keys(rows)) {
		row := rows[key]
		row.Object = DestinationObject(row.Object)
		row.Payload.ObjectKey = DestinationObject(row.Payload.ObjectKey)
		table, _, _ := strings.Cut(key, "/")
		switch table {
		case "mp_user_preference":
			if !records.ValidID(row.User) {
				return bad
			}
			d := newDisplay(row.User)
			d.base = shared
			overrides, err := preferenceOverrides([]byte(row.Values), true)
			if err != nil {
				return err
			}
			if err := b.preferenceScope(d, overrides); err != nil {
				return err
			}
			if err := b.addDisplay(d); err != nil {
				return err
			}
		case "mp_record_favorite":
			if !records.ValidID(row.Recipient) || !records.ValidID(row.Record) || !b.cat.HasRecordObject(row.Object) {
				return bad
			}
			b.Favorites = append(b.Favorites, ImportedFavorite{row.Recipient, row.Object, row.Record})
		case "mp_user_notification":
			object, record, kind := row.Payload.ObjectKey, row.Payload.RecordID, row.Kind
			switch kind {
			case "record_feed":
				kind = "favorite"
			case "task_reminder", "workflow_request":
				object, record = "Task", row.Payload.TaskID
				if kind == "workflow_request" {
					kind = "task_assignment"
				}
				if tasks == nil {
					tasks = map[string]json.RawMessage{}
					if raw := sections["records:Task"]; raw != nil && json.Unmarshal(raw, &tasks) != nil {
						return bad
					}
				}
				if tasks[record] == nil {
					b.warn("legacy_notification")
					continue
				}
			default:
				b.warn("legacy_notification")
				continue
			}
			if !records.ValidID(row.ID) || !records.ValidID(row.Recipient) || !records.ValidID(record) || !b.cat.HasRecordObject(object) || row.Created.IsZero() {
				return bad
			}
			b.Notifications = append(b.Notifications, ImportedNotice{ImportedFavorite{row.Recipient, object, record}, row.ID, kind, row.Created, row.Read, row.Dismissed})
		case "mp_task_assignment_seen":
			if !records.ValidID(row.Task) || !records.ValidID(row.Assignee) {
				return bad
			}
			b.Seen = append(b.Seen, ImportedAssignment{row.Assignee, row.Task})
		case "mp_task_workspace_order":
			if !records.ValidID(row.Task) {
				return bad
			}
			if b.TaskOrder == nil {
				b.TaskOrder = map[string]int64{}
			}
			b.TaskOrder[row.Task] = row.Rank
		case "mp_filter_preset":
			if !records.ValidID(row.ID) || !records.ValidID(row.Owner) || !b.cat.HasRecordObject(row.Object) {
				return bad
			}
			filters, err := jsonutil.ParseValue([]byte(row.Conditions))
			list, ok := filters.([]any)
			if err != nil || !ok {
				return bad
			}
			filter, valid := oldConditions(row.Object, "and", list)
			if !valid || row.Incremental {
				b.warn("legacy_view")
			}
			if !valid {
				continue
			}
			spec := records.ViewSpec{Name: row.Name, Scope: records.PersonalView, Filter: filter}
			if row.Shared {
				spec.Scope = records.SharedView
				row.Owner = ""
			}
			if spec.Validate() != nil {
				return bad
			}
			views[row.ID] = true
			b.Views = append(b.Views, ImportedView{row.Object, row.Owner, row.ID, spec})
		case "mp_filter_favorite":
			if !records.ValidID(row.User) || !records.ValidID(row.Preset) {
				return bad
			}
			b.ViewFavorites = append(b.ViewFavorites, ImportedStar{row.User, row.Preset})
		default:
			return bad
		}
	}
	b.ViewFavorites = slices.DeleteFunc(b.ViewFavorites, func(s ImportedStar) bool {
		if views[s.View] {
			return false
		}
		b.warn("legacy_view")
		return true
	})
	return nil
}

func oldConditions(object, logic string, list []any) (json.RawMessage, bool) {
	return mappedConditions(logic, list, func(key string) string { return DestinationField(object, key) })
}

func mappedConditions(logic string, list []any, attribute func(string) string) (json.RawMessage, bool) {
	if logic != "and" && logic != "or" {
		return nil, false
	}
	var args []json.RawMessage
	for _, raw := range list {
		item, ok := raw.(map[string]any)
		if !ok {
			return nil, false
		}
		if group, ok := item["filters"].([]any); ok {
			if !entityKeys(item, "logic", "filters") {
				return nil, false
			}
			child, valid := mappedConditions(stringValue(item, "logic"), group, attribute)
			if !valid || child == nil {
				return nil, false
			}
			args = append(args, child)
			continue
		}
		field, op := attribute(stringValue(item, "field")), stringValue(item, "op")
		if !metadata.ValidResourceKey(field) || !entityKeys(item, "field", "op", "value") {
			return nil, false
		}
		negated := op == "is_not_null" || op == "not_contains" || op == "not_starts_with"
		switch op {
		case "eq", "ne", "gt", "gte", "lt", "lte", "contains":
		case "not_contains":
			op = "contains"
		case "starts_with", "not_starts_with":
			op = "startsWith"
		case "in":
			op = "oneOf"
		case "not_in":
			op = "notOneOf"
		case "is_null", "is_not_null":
			op = "isNull"
		default:
			return nil, false
		}
		term := map[string]any{"field": field, "op": op}
		if op != "isNull" {
			value, exists := item["value"]
			if _, complex := value.(map[string]any); complex || !exists {
				return nil, false
			}
			term["value"] = value
		}
		if negated {
			term = map[string]any{"op": "not", "args": []any{term}}
		}
		args = append(args, entityJSON(term))
	}
	switch len(args) {
	case 0:
		return nil, true
	case 1:
		return args[0], true
	default:
		return entityJSON(map[string]any{"op": logic, "args": args}), true
	}
}

func (b *presentationBuilder) boardSettings(data []byte, d *display) error {
	settings, err := jsonutil.ParseObject(data)
	if err != nil {
		return SectionError("legacy_setting")
	}
	// Revision rows can survive a change of the active status field. Only
	// use one as a fallback when it identifies a single unambiguous board.
	fallback := map[string]string{}
	for _, key := range slices.Sorted(maps.Keys(settings)) {
		row := settings[key]
		table, _, _ := strings.Cut(key, "/")
		switch table {
		case "mp_kanban_board":
			values, _ := row.(map[string]any)
			owner := stringValue(values, "object_id")
			field, ok := strings.CutPrefix(stringValue(values, "status_field_id"), owner+".")
			object := DestinationObject(owner)
			if owner == "" || !ok || field == "" {
				return SectionError("legacy_setting")
			}
			if d.tabs[object]["board"]["groupBy"] != nil {
				continue
			}
			field = b.fieldKey(object, field)
			if field == "" {
				b.warn("legacy_view")
				continue
			}
			if previous, ok := fallback[object]; ok && previous != field {
				b.warn("legacy_view")
				fallback[object] = ""
				continue
			}
			fallback[object] = field
		case "mp_kanban_position":
			// A shared workspace document is visible even to readers denied
			// access to the records. Never publish record UUIDs there.
			b.warn("legacy_view")
		}
	}
	for object, field := range fallback {
		if field != "" {
			d.tab(object, "board")["groupBy"] = field
		}
	}
	return nil
}
