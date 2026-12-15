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

	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

type display struct {
	user             string
	theme, workspace preferences.Values
	base             *display
	tabs             map[string]map[string]map[string]any
	taskOutcomeBoard bool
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

func (b *presentationBuilder) fieldList(object string, fields []string, section string) []string {
	result := []string{}
	for _, name := range fields {
		key := b.listColumn(object, name, section)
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

// V1 exported only differences from installation defaults. A whole restore
// must preserve those defaults even if the new browser would choose differently.
func restoreAppearanceDefaults(values map[string]any) {
	for _, key := range []string{"theme", "language", "timeZone"} {
		if _, supplied := values[key]; !supplied {
			values[key] = snapshotDefaults[key]
		}
	}
}

// Each v1 column was a single palette, with one base swatch and three
// alternatives. The current shell owns the shade in light and dark mode.
var legacyAccentColumns = []struct {
	palette, base, pale, light, dark string
}{
	{"red", "#fb2c36", "#fee2e2", "#fca5a5", "#9f0712"},
	{"orange", "#f97316", "#ffedd5", "#fdba74", "#9a3412"},
	{"yellow", "#efb100", "#fef9c3", "#fde047", "#894b00"},
	{"lime", "#84cc16", "#ecfccb", "#bef264", "#3f6212"},
	{"green", "#00c950", "#dcfce7", "#86efac", "#016630"},
	{"teal", "#14b8a6", "#ccfbf1", "#5eead4", "#115e59"},
	{"cyan", "#00cddd", "#cffafe", "#67e8f9", "#155e75"},
	{"sky", "#0ea5e9", "#e0f2fe", "#7dd3fc", "#075985"},
	{"blue", "#3b82f6", "#dbeafe", "#93c5fd", "#1e40af"},
	{"indigo", "#6366f1", "#e0e7ff", "#a5b4fc", "#3730a3"},
	{"purple", "#a855f7", "#f3e8ff", "#d8b4fe", "#6b21a8"},
	{"zinc", "#52525b", "#e4e4e7", "#a1a1aa", "#000000"},
}

func (b *presentationBuilder) accent(d *display, color string) {
	if color == snapshotDefaults["accentColor"] {
		d.workspace["accentColor"] = entityJSON("blue")
		return
	}
	// Vue inverted both black and white to the same monochrome accent.
	if color == "#ffffff" {
		color = "#000000"
	}
	for _, column := range legacyAccentColumns {
		if color == column.pale || color == column.light || color == column.dark {
			b.warn("legacy_ui_palette")
		} else if color != column.base {
			continue
		}
		d.workspace["accentColor"] = entityJSON(column.palette)
		return
	}
	b.warn("legacy_ui_accent")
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
				b.warn("legacy_ui_card_width")
			}
			continue
		case "density":
			if text != "comfortable" {
				b.warn("legacy_ui_density")
			}
			continue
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
			if lang := legacyLocale(text); lang != "" {
				d.theme["locale"] = entityJSON(lang)
			} else {
				b.warn("legacy_ui_language")
			}
			continue
		case "timeZone":
			if _, err := time.LoadLocation(text); text != "" && err == nil {
				d.workspace[key] = entityJSON(text)
			} else {
				b.warn("legacy_ui_time_zone")
			}
			continue
		case "taskDayStart":
			if dayStart.MatchString(text) {
				d.workspace[key] = entityJSON(text)
			} else {
				b.warn("legacy_ui_day_start")
			}
			continue
		case "kanbanColumnWidth":
			if n, err := strconv.Atoi(string(entityJSON(value))); err == nil && n >= 240 && n <= 480 && n%20 == 0 {
				d.workspace[key] = entityJSON(n)
			} else {
				b.warn("legacy_ui_column_width")
			}
			continue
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
				if legacyTagObject(original) {
					continue
				}
				object := DestinationObject(original)
				if !b.cat.HasRecordObject(object) {
					b.WarnAt("legacy_view_options", WarningLocation{Object: original, Section: "table", Setting: "records"})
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
					b.warn("legacy_ui_notification")
				}
			}
			next["categories"] = channels
			d.workspace[key] = entityJSON(next)
			continue
		case "accentColor":
			b.accent(d, strings.ToLower(text))
			continue
		case "calendar":
			if err := b.calendarOptions(d, entityJSON(value)); err != nil {
				return err
			}
			continue
		case "taskCalendar":
			// The separate task calendar has no preference consumer. Applying
			// its hours to the global calendar would change a different view.
			if settings, ok := value.(map[string]any); !ok || len(settings) > 0 {
				b.warn("legacy_ui_task_calendar")
			}
			continue
		}
		b.warn("legacy_ui_appearance")
	}
	return nil
}

func (b *presentationBuilder) calendarOptions(d *display, data []byte) error {
	var cal struct {
		ColorByObject *bool
		AllDayHeight  *int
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
	if cal.AllDayHeight != nil {
		b.allDayHeight(display, "", *cal.AllDayHeight)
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
			b.WarnAt("legacy_ui_calendar_object", WarningLocation{Object: source.ObjectKey, Section: "calendar"})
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
		} else if source.Mapping["enabled"] != true {
			// Explicit mappings already reported any invalid start field.
			b.WarnAt("legacy_calendar_mapping", WarningLocation{Object: source.ObjectKey, Section: "calendar", Setting: "startField"})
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

func (b *presentationBuilder) allDayHeight(display map[string]any, object string, height int) bool {
	if display == nil || height < 24 || height > 600 {
		b.WarnAt("legacy_ui_calendar_height", WarningLocation{Object: object, Section: "calendar", Setting: "allDayHeight"})
		return false
	}
	display["allDayHeight"] = height
	return true
}

func (b *presentationBuilder) recordOptions(d *display, object string, raw map[string]any) {
	var src struct {
		Columns, ColumnOrder, KanbanFields, HiddenKanbanColumns []string
		Widths                                                  map[string]int
		Sort                                                    struct{ Field, Direction string }
		RowHeight, View                                         string
	}
	warnOption := func(key string) {
		b.WarnAt("legacy_view_options", WarningLocation{Object: object, Section: "table", Setting: key})
	}
	if json.Unmarshal(entityJSON(raw), &src) != nil {
		warnOption("records")
		return
	}
	for key, value := range raw {
		switch key {
		case "columns", "columnOrder", "kanbanFields", "hiddenKanbanColumns", "widths", "sort", "rowHeight", "view", "relatedTables":
			// Converted below.
		case "favoriteOverdue", "hideTaskStageHint":
			if value == true {
				warnOption(key)
			}
		case "paneWidth":
			// The v1 schema retained this key, but record panes already read
			// cardWidths from the shell. Never overwrite that active preference.
			var width int
			if value != nil && (json.Unmarshal(entityJSON(value), &width) != nil || width < 240 || width > 1600) {
				warnOption(key)
			}
		case "metricPresets":
			for metric, id := range property(raw, key) {
				if id != nil && id != "" {
					warnOption(key + "." + metric)
				}
			}
		case "allDayHeight":
			if value == nil {
				continue
			}
			// A tab override replaces the entire display document. Keep the
			// published period and hours without mutating other users' defaults.
			base := d
			if d.base != nil {
				base = d.base
			}
			shared, _ := base.tabs[object]["calendar"]["display"].(map[string]any)
			display := maps.Clone(shared)
			var height int
			if json.Unmarshal(entityJSON(value), &height) != nil {
				height = 0
			}
			if b.allDayHeight(display, object, height) {
				d.tab(object, "calendar")["display"] = display
			}
		case "cardRelatedFields":
			if fields, _ := value.([]any); len(fields) > 0 {
				b.WarnAt("legacy_relation_view", WarningLocation{Object: object, Section: "detail", Setting: key})
			}
		default:
			warnOption(key)
		}
	}
	if d.base != nil {
		b.readRelatedTables(object, raw, d)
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
				// A width override alone inherits the list's visible columns.
				// A hidden field may still have its own saved width.
				fields, _ := b.cat.RecordFields(object)
				for _, field := range fields {
					if _, _, visible := b.listField(object, field); visible {
						keys = append(keys, field)
					} else if _, explicit := src.Widths[field]; explicit && !b.tags.field(object, field) {
						b.WarnAt("legacy_placement_field", WarningLocation{Object: object, Field: field, Section: "list", Setting: "widths"})
					}
				}
			}
		}
		var columns []records.ViewColumn
		seen := map[string]bool{}
		for _, old := range keys {
			if src.Columns != nil && !slices.Contains(src.Columns, old) {
				continue
			}
			name := b.listColumn(object, old, "list")
			if name == "" || seen[name] {
				continue
			}
			seen[name] = true
			width, explicit := src.Widths[old]
			if !explicit {
				width = widths[name]
			}
			if width != 0 && (width < 40 || width > 4096) {
				b.WarnAt("legacy_placement_size", WarningLocation{Object: object, Field: old, Section: "list", Setting: "widths"})
				width = 0
			}
			columns = append(columns, records.ViewColumn{Field: name, Width: width})
		}
		if len(columns) > 0 {
			table["columns"] = columns
		} else {
			b.WarnAt("legacy_placement_empty", WarningLocation{Object: object, Section: "list", Setting: "columns"})
		}
	}
	if src.KanbanFields != nil {
		d.tab(object, "board")["extra"] = b.fieldList(object, src.KanbanFields, "kanban")
	}
	if src.HiddenKanbanColumns != nil {
		base := d
		if d.base != nil {
			base = d.base
		}
		// Published exclusions already use destination keys. Convert only
		// the v1 visibility preferences, then combine the two sets.
		omitted, _ := base.tabs[object]["board"]["hidden"].([]string)
		hidden := make([]any, 0, len(omitted)+len(src.HiddenKanbanColumns))
		for _, key := range omitted {
			hidden = append(hidden, key)
		}
		for _, key := range src.HiddenKanbanColumns {
			options := []any{key}
			if key == "__null" {
				options[0] = nil
			} else if object == "Task" && base.taskOutcomeBoard {
				translated, ok := taskOutcomeOptions(options)
				if !ok {
					b.WarnAt("legacy_board_columns", WarningLocation{Object: object, Section: "kanban", Field: "taskOutcome", Setting: "hiddenKanbanColumns"})
					continue
				}
				options = translated
			}
			for _, value := range options {
				if !slices.Contains(hidden, value) {
					hidden = append(hidden, value)
				}
			}
		}
		board := d.tab(object, "board")
		board["hidden"] = hidden
		// Personal exclusions belong to the imported grouping, even if the
		// workspace later switches to a field with overlapping option keys.
		if group, ok := base.tabs[object]["board"]["groupBy"].(string); ok {
			board["groupBy"] = group
		}
	}
	if lines := map[string]string{"small": "oneLine", "medium": "twoLines", "large": "fourLines"}[src.RowHeight]; lines != "" {
		table["lines"] = lines
	}
	if mode := map[string]string{"table": "table", "kanban": "board", "calendar": "calendar"}[src.View]; mode != "" {
		table["mode"] = mode
	}
	if src.Sort.Field != "" && !b.tags.field(object, src.Sort.Field) {
		key := b.tableAttribute(object, src.Sort.Field, true)
		if _, _, visible := b.listField(object, viewFieldKey(object, src.Sort.Field)); !visible || key == "" || src.Sort.Direction != "asc" && src.Sort.Direction != "desc" {
			b.WarnAt("legacy_view_sort", WarningLocation{Object: object, Section: "table", Setting: "sort", Field: src.Sort.Field})
		} else {
			table["sort"] = []records.QuerySort{{Field: key, Desc: src.Sort.Direction == "desc"}}
		}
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
	Shared                     bool
	Incremental                *bool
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
	skipped := map[string]bool{}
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
			// Resolve per-widget overrides against the published layouts
			// before validating and emitting this account's documents.
			b.personalDisplays = append(b.personalDisplays, d)
		case "mp_record_favorite":
			if legacyTagObject(row.Object) {
				continue
			}
			if !records.ValidID(row.Recipient) || !records.ValidID(row.Record) || !b.cat.HasRecordObject(row.Object) {
				return bad
			}
			b.Favorites = append(b.Favorites, ImportedFavorite{row.Recipient, row.Object, row.Record})
		case "mp_user_notification":
			object, record, kind := row.Payload.ObjectKey, row.Payload.RecordID, row.Kind
			switch kind {
			case "record_feed":
				if legacyTagObject(object) {
					continue
				}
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
			if legacyTagObject(row.Object) {
				skipped[row.ID] = true
				continue
			}
			if !records.ValidID(row.ID) || !records.ValidID(row.Owner) || !b.cat.HasRecordObject(row.Object) {
				return bad
			}
			filters, err := jsonutil.ParseValue([]byte(row.Conditions))
			list, ok := filters.([]any)
			if err != nil || !ok {
				return bad
			}
			conditions := viewFilter{presentationBuilder: b, object: row.Object, allowLinks: true}
			filter, valid := conditions.convert(list)
			if !valid {
				b.warn("legacy_filter_preset")
				continue
			}
			// V1's default and the quick-filter bar both append conditions.
			// A preset that replaced the selection now needs an explicit action.
			if row.Incremental != nil && !*row.Incremental {
				b.warn("legacy_filter_incremental")
			}
			if conditions.linked {
				b.viewLinks[row.ID] = true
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
		if skipped[s.View] {
			return true
		}
		if views[s.View] {
			return false
		}
		b.warn("legacy_filter_preset")
		return true
	})
	return nil
}

func (b *presentationBuilder) boardSettings(d *display, sections map[string][]byte) error {
	settings, err := sectionRows(sections, "settings")
	if err != nil {
		return SectionError("legacy_setting")
	}
	// Revision rows can survive a change of the active status field. Only
	// use one as a fallback when it identifies a single unambiguous board.
	fallback := map[string]string{}
	rows := map[string]map[string]any{}
	var stages taskBoardStages
	positions := map[[3]string]int{}
	byOutcome := map[string]bool{}
	taskStatus := false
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
			source := WarningLocation{Object: owner, Field: field, Section: "kanban"}
			field = viewFieldKey(object, field)
			if _, valid := b.boardOptions(object, field); !valid {
				b.WarnAt("legacy_board_group", source)
				continue
			}
			if previous, ok := fallback[object]; ok && previous != field {
				b.WarnAt("legacy_board_group", source)
				fallback[object] = ""
				continue
			}
			fallback[object] = field
		case "mp_kanban_position":
			values, _ := row.(map[string]any)
			rank, _ := values["rank_value"].(json.Number)
			if value, err := rank.Int64(); err == nil && value > 0 {
				owner := stringValue(values, "object_id")
				if _, ok := rows[owner]; !ok {
					rows[owner], err = sectionRows(sections, "records:"+owner)
					if err != nil {
						return SectionError("legacy_record")
					}
				}
				field, qualified := strings.CutPrefix(stringValue(values, "status_field_id"), owner+".")
				if !qualified {
					field = ""
				}
				if stages == nil && owner == "Task" && (field == "stageId" || field == "taskOutcome") {
					stages = sourceTaskStages(settings)
				}
				pos, reason := b.boardPosition(owner, field, values, rows[owner], value, stages)
				if reason == inactiveBoardPosition {
					// The v1 backup included old ranks even when the board read
					// the record as unranked in its current column.
					continue
				}
				id := [3]string{pos.Object, pos.Field, pos.Record}
				if index, duplicate := positions[id]; reason == "" && duplicate {
					reason = "duplicatePosition"
					// The task workspace's own stage rank takes priority over
					// a second board grouped by the coarser outcome enum.
					if owner == "Task" && field == "stageId" && byOutcome[pos.Record] {
						b.BoardPositions[index] = pos
						delete(byOutcome, pos.Record)
						field = "taskOutcome"
					}
				}
				if reason != "" {
					location := WarningLocation{Object: owner, Field: field, Section: "kanban", Setting: reason}
					b.WarnAt("legacy_board_position", location)
					continue
				}
				positions[id] = len(b.BoardPositions)
				b.BoardPositions = append(b.BoardPositions, pos)
				if pos.Object == "Task" && pos.Field == "status" {
					taskStatus = true
					byOutcome[pos.Record] = field == "taskOutcome"
				}
			}
		}
	}
	// The dedicated v1 task workspace used stageId independently of the
	// object's view definition. Its ranks alone identify the status board.
	if taskStatus && d.tabs["Task"]["board"]["groupBy"] == nil {
		fallback["Task"] = "status"
	}
	for object, field := range fallback {
		if field != "" {
			d.tab(object, "board")["groupBy"] = field
		}
	}
	for _, object := range slices.Sorted(maps.Keys(d.tabs)) {
		board := d.tabs[object]["board"]
		field, _ := board["groupBy"].(string)
		if field == "" {
			continue
		}
		// RecordListPage never passed its table sort to the v1 KanbanBoard.
		// Personal table settings must not override this shared default.
		board["boardOrder"] = "manual"
		if object == "Task" && field == "status" {
			// A status can combine several unrelated workspace stages.
			continue
		}
		source, ok := rows[object]
		if !ok {
			source, err = sectionRows(sections, "records:"+object)
			if err != nil {
				return SectionError("legacy_record")
			}
		}
		b.completeBoardOrder(object, field, source, positions)
	}
	return nil
}
