package transfer

import (
	"bytes"
	"cmp"
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

// In v2/3 each form has its own document. The v4/v5 detail document
// describes the standard card, with an optional independent full variant.
type oldLayout struct {
	FormatVersion   int
	Entity, Kind    string
	Fields, Sidebar []string
	Blocks          []struct {
		Title, TitleKey string
		Rows            []struct {
			Columns []struct {
				Fields []string
				Width  int
			}
		}
	}
	TableColoring map[string]any
	oldVariant
	oldTableCatalog
	FullLayout      *oldVariant
	TaskFieldScopes map[string]string
}
type oldVariant struct {
	Main                   *oldWidget
	Left                   []string
	LeftWidgets            []oldWidget
	StartTab, StartCardTab string
	Tabs                   []oldSection
	CardTabs               []oldCardTab
	TaskListTemplates      json.RawMessage
}
type oldCardTab struct {
	ID, Title, TitleKey  string
	SectionIDs, Services []string
}
type oldSection struct {
	ID, Title, TitleKey string
	Widgets             []oldWidget
	Rows                []struct{ WidgetIDs []string }
	ExpandedOnOpen      *bool
}
type oldWidget struct {
	ID, Kind, Field, Title, LabelPosition, CollectionStyle string
	X, LabelWidth, WidthUnits                              int
	Y, Height                                              float64
	HideTitle                                              bool
	Analytics                                              json.RawMessage
	Children                                               []oldWidget
	View                                                   *oldRelationView
	MiniTable                                              *struct {
		Display string
		Presets map[string]string
	}
}

type cardTab struct {
	TitleKey string        `json:"titleKey,omitempty"`
	Title    string        `json:"title"`
	Start    bool          `json:"start,omitempty"`
	Sections []cardSection `json:"sections,omitempty"`
	Groups   []cardGroup   `json:"groups"`
}
type cardSection struct {
	TitleKey  string `json:"titleKey,omitempty"`
	Title     string `json:"title"`
	Columns   int    `json:"columns"`
	Collapsed bool   `json:"collapsed,omitempty"`
}
type cardGroup struct {
	TitleKey   string                   `json:"titleKey,omitempty"`
	Title      string                   `json:"title"`
	Style      string                   `json:"style"`
	Width      string                   `json:"width"`
	LabelWidth int                      `json:"labelWidth"`
	Widget     string                   `json:"widget"`
	Section    int                      `json:"section,omitempty"`
	HideTitle  bool                     `json:"hideTitle,omitempty"`
	Rows       [][]string               `json:"rows"`
	Analytics  map[string]any           `json:"analytics,omitempty"`
	Settings   map[string]cardPlacement `json:"settings,omitempty"`
}
type cardPlacement struct {
	Title        string                   `json:"title,omitempty"`
	Style        string                   `json:"style,omitempty"`
	Units        int                      `json:"units,omitempty"`
	LabelWidth   int                      `json:"labelWidth,omitempty"`
	RelationView string                   `json:"relationView,omitempty"`
	AllowAdd     *bool                    `json:"allowAdd,omitempty"`
	Tables       map[string]relationTable `json:"tables,omitempty"`
}

func (p cardPlacement) configured() bool {
	return p.Title != "" || p.Style != "" || p.Units != 0 || p.LabelWidth != 0 ||
		p.RelationView != "" || p.AllowAdd != nil || len(p.Tables) > 0
}

func layoutGroup(widget, title string) cardGroup {
	return cardGroup{Title: title, Style: "linear", LabelWidth: 160, Widget: widget, Width: "full", Rows: [][]string{}}
}

type cardBuilder struct {
	source string
	*presentationBuilder
	object         string
	kind           string
	variant        string
	titleField     string
	hasNativeField bool
	fields         []string
	declared       map[string]bool
	taskScopes     map[string]string
	taskScope      string
}

// All rows and nested widgets in one section share placement uniqueness.
// The layout manifest declares each dependency once across all sections and tabs.
type sectionBuilder struct {
	*cardBuilder
	placed         map[string]bool
	hasTaskControl bool
}

func (c *cardBuilder) section() *sectionBuilder {
	return &sectionBuilder{cardBuilder: c, placed: map[string]bool{}}
}

// taskOutcome was a read-only projection of completion. Prefer the
// editable placement even when the projection came first in this section.
func (c *sectionBuilder) checkTaskControls(fields ...string) {
	for _, field := range fields {
		if (field == "completed" || field == "stageId" || field == "status") && !c.skipField(field) {
			c.hasTaskControl = true
		}
	}
}

func (c *sectionBuilder) findTaskControls(widgets []oldWidget) {
	for _, w := range widgets {
		switch w.Kind {
		case "group":
			c.findTaskControls(w.Children)
		case "field", "relation":
			c.checkTaskControls(w.Field)
		}
	}
}

func (c *cardBuilder) widgetSection(rows ...[]oldWidget) []cardGroup {
	section := c.section()
	if c.object == "Task" {
		for _, row := range rows {
			section.findTaskControls(row)
		}
	}
	var groups []cardGroup
	for _, row := range rows {
		groups = append(groups, section.widgets(row)...)
	}
	return groups
}

func (tab *cardTab) addSection(section cardSection, groups []cardGroup) {
	for i := range groups {
		groups[i].Section = len(tab.Sections)
	}
	tab.Groups = append(tab.Groups, groups...)
	tab.Sections = append(tab.Sections, section)
}

// Record information uses tiles even if a legacy group or an individual
// row requested left-aligned labels. Keep the remaining placement options.
func (tab cardTab) tileRecordInfo() {
	for i := range tab.Groups {
		group := &tab.Groups[i]
		if group.Widget != "fields" && group.Widget != "relations" {
			continue
		}
		info := tab.TitleKey == "taskRecordInfo" || group.TitleKey == "taskRecordInfo" ||
			group.Section < len(tab.Sections) && tab.Sections[group.Section].TitleKey == "taskRecordInfo"
		if info {
			group.Style = "tile"
		}
		for _, row := range group.Rows {
			for _, name := range row {
				if !info && name != "createdAt" && name != "updatedAt" && name != "createdBy" && name != "updatedBy" {
					continue
				}
				p := group.Settings[name]
				if group.Style == "tile" && p.Style != "linear" {
					continue
				}
				if group.Settings == nil {
					group.Settings = map[string]cardPlacement{}
				}
				p.Style = "tile"
				group.Settings[name] = p
			}
		}
	}
}

func viewFieldKey(object, key string) string {
	key = DestinationField(object, key)
	switch key {
	case "$createdAt", "$createdBy", "$updatedAt", "$updatedBy":
		key = key[1:]
	}
	return key
}

func (c *cardBuilder) warnLayout(code, field, setting string) {
	c.WarnAt(code, WarningLocation{Object: c.object, Section: c.kind, Field: field, Setting: setting})
}

func (c *cardBuilder) titleKey(title, key string) string {
	if title != "" || key == "" {
		return ""
	}
	switch key {
	case "details", "main", "taskRecordInfo", "taskOverview":
		return key
	default:
		c.warnLayout("legacy_layout_title", "", "titleKey")
		return ""
	}
}

func configured(raw json.RawMessage) bool {
	switch strings.TrimSpace(string(raw)) {
	case "", "{}", "[]", "null":
		return false
	default:
		return true
	}
}

// The v1 task renderer always hid this stored scheduling flag.
func hiddenCardField(object, raw string) bool {
	return object == "Task" && raw == "rollUpDueDate"
}

func (b *presentationBuilder) placementWarning(object, field string) string {
	if b.pipelines[object].replacedFieldRole(field) != "" {
		return "legacy_pipeline_presentation"
	}
	return "legacy_placement_field"
}

func (c *sectionBuilder) skipField(raw string) bool {
	scope := c.taskScopes[raw]
	return hiddenCardField(c.object, raw) || c.object == "Task" && scope != "" && scope != "all" && scope != c.taskScope
}

func (c *sectionBuilder) accept(raw string) string {
	if c.tags.field(c.object, raw) {
		c.hasNativeField = true
		return ""
	}
	if c.skipField(raw) {
		return ""
	}
	// The single pipeline is implicit. On saved cards the strip owns
	// entry and duration. V1 never displayed them on the create form.
	// Preserve an intentionally empty body even for a strip-only card.
	if c.pipelines[c.object].replacedFieldRole(raw) != "" {
		c.hasNativeField = true
		return ""
	}
	name := viewFieldKey(c.object, raw)
	if !records.ReadableField(c.cat, access.Principal{}, c.object, name) {
		c.warnLayout("legacy_placement_field", raw, "fields")
		return ""
	}
	// The renderer binds the title from the record schema, independently of
	// body placements. Legacy cards often repeated it in several sections.
	if name == c.titleField {
		c.hasNativeField = true
		return ""
	}
	if c.object == "Task" && name == "status" && raw != name {
		if c.placed[raw] {
			c.warnLayout("legacy_placement_duplicate", raw, "fields")
			return ""
		}
		c.placed[raw] = true
		if c.placed[name] || raw == "taskOutcome" && c.hasTaskControl {
			return ""
		}
	}
	if c.placed[name] {
		c.warnLayout("legacy_placement_duplicate", raw, "fields")
		return ""
	}
	c.placed[name] = true
	if !c.declared[name] {
		c.declared[name] = true
		c.fields = append(c.fields, name)
	}
	return name
}

func (c *sectionBuilder) fieldRows(group *cardGroup, fields []string, limit int) {
	names := []string{}
	for _, name := range fields {
		if key := c.accept(name); key != "" {
			names = append(names, key)
		}
	}
	for row := range slices.Chunk(names, limit) {
		group.Rows = append(group.Rows, row)
	}
}

// Task contexts are polymorphic CRM links maintained by the task service.
// Keep their position without declaring a fictitious record field.
func (c *sectionBuilder) cardRows(tab *cardTab, group *cardGroup, fields []string, limit int) {
	if c.object == "Task" {
		for {
			at := slices.Index(fields, "contexts")
			if at < 0 {
				break
			}
			c.fieldRows(group, fields[:at], limit)
			if len(group.Rows) > 0 {
				tab.Groups = append(tab.Groups, *group)
				*group = layoutGroup("fields", "")
			}
			tab.Groups = append(tab.Groups, c.widgets([]oldWidget{{Kind: "field", Field: "contexts"}})...)
			fields = fields[at+1:]
		}
	}
	c.fieldRows(group, fields, limit)
}

func (b *presentationBuilder) readLayouts(keys []string, sections map[string][]byte, shared *display) ([]oldLayout, error) {
	// A relation widget references the target's detail layout, which can occur
	// later in the archive or refer back to the source object.
	b.tableCatalogs = map[string]oldTableCatalog{}
	var docs []oldLayout
	for _, key := range keys {
		if !strings.HasPrefix(key, "layout:") {
			continue
		}
		var doc oldLayout
		if !parsePresentation(sections[key], &doc) || doc.FormatVersion < 2 || doc.FormatVersion > 5 || key != "layout:"+doc.Entity+":"+doc.Kind || !b.cat.HasRecordObject(DestinationObject(doc.Entity)) {
			return nil, SectionError("legacy_layout")
		}
		if doc.Kind == "list" || doc.Kind == "kanban" {
			doc.Entity = DestinationObject(doc.Entity)
			if err := b.viewLayout(doc, shared); err != nil {
				return nil, err
			}
			continue
		}
		if doc.Kind == "detail" && doc.FormatVersion >= 4 {
			b.tableCatalogs[DestinationObject(doc.Entity)] = doc.oldTableCatalog
		}
		docs = append(docs, doc)
	}
	return docs, nil
}

func (b *presentationBuilder) cardLayout(doc oldLayout, sections map[string][]byte) error {
	source := doc.Entity
	doc.Entity = DestinationObject(source)
	switch doc.Kind {
	case "mobile_create", "mobile_detail":
		// There is no separate mobile renderer. Only use the single-column
		// document when a dedicated desktop layout would not be displaced.
		doc.Kind = strings.TrimPrefix(doc.Kind, "mobile_")
		if sections["layout:"+source+":"+doc.Kind] != nil {
			// Layout keys are sorted, so the desktop variant was converted
			// first. A rejected empty variant should not displace mobile data.
			for _, desktop := range b.Layouts {
				if desktop.Object == doc.Entity && desktop.Kind == doc.Kind {
					if !b.matchesMobile(doc, desktop.Layout) {
						b.WarnAt("legacy_layout_mobile", WarningLocation{Object: doc.Entity, Section: doc.Kind, Setting: "mobile"})
					}
					return nil
				}
			}
		}
	case "compact", "detail", "create":
	default:
		return SectionError("legacy_layout")
	}
	if doc.FormatVersion < 4 {
		return b.storeLayout(source, doc, doc.Kind, nil)
	}
	if doc.Kind != "detail" {
		return SectionError("legacy_layout")
	}
	title := b.cat.TitleField(doc.Entity)
	if doc.Entity == "Task" {
		delete(doc.TaskFieldScopes, "tags")
	}
	for key, scope := range doc.TaskFieldScopes {
		if scope != "all" && tasks.LayoutKey("detail", scope) == "" && !hiddenCardField(doc.Entity, key) && viewFieldKey(doc.Entity, key) != title {
			b.WarnAt("legacy_layout_task_scope", WarningLocation{Object: doc.Entity, Section: doc.Kind, Field: key, Setting: "taskFieldScopes"})
		}
	}
	if sections["layout:"+source+":compact"] == nil {
		if err := b.storeLayout(source, doc, "compact", &doc.oldVariant); err != nil {
			return err
		}
	}
	variant := doc.FullLayout
	if variant == nil {
		variant = &doc.oldVariant
	}
	return b.storeLayout(source, doc, "detail", variant)
}

// Mobile v1 forms were ordered field lists. Compare the actual rows, since
// the dependency manifest loses repeated placements and tab boundaries.
func (b *presentationBuilder) matchesMobile(doc oldLayout, layout records.Layout) bool {
	if doc.Fields == nil || doc.Blocks != nil || len(doc.Sidebar) > 0 {
		return false
	}
	var tabs []cardTab
	if json.Unmarshal(layout.Content, &tabs) != nil || len(tabs) != 1 {
		return false
	}
	var desktop, mobile []string
	for _, group := range tabs[0].Groups {
		if doc.Entity == "Task" && doc.Kind == "detail" && group.Widget == "resources" {
			// A mobile field list receives this same implicit service.
			continue
		}
		if group.Widget != "fields" {
			return false
		}
		desktop = append(desktop, slices.Concat(group.Rows...)...)
	}
	title := b.cat.TitleField(doc.Entity)
	for _, raw := range doc.Fields {
		if b.tags.field(doc.Entity, raw) || b.pipelines[doc.Entity].replacedFieldRole(raw) != "" {
			continue
		}
		key := viewFieldKey(doc.Entity, raw)
		if key != title && !hiddenCardField(doc.Entity, raw) {
			mobile = append(mobile, key)
		}
	}
	return slices.Equal(desktop, mobile)
}

func (b *presentationBuilder) storeLayout(source string, doc oldLayout, kind string, variant *oldVariant) error {
	if doc.Entity == "Task" && variant != nil && variant.Main != nil && (configured(variant.TaskListTemplates) || len(doc.TaskFieldScopes) > 0) {
		return b.taskLayouts(doc, kind, *variant)
	}
	if variant != nil && configured(variant.TaskListTemplates) && (doc.Entity != "Task" || variant.Left == nil) {
		b.WarnAt("legacy_layout_task_template", WarningLocation{Object: doc.Entity, Section: kind, Setting: "taskListTemplates"})
	}
	return b.storeCard(source, doc, kind, variant, "")
}

func (b *presentationBuilder) storeCard(source string, doc oldLayout, kind string, variant *oldVariant, scope string) error {
	c := cardBuilder{
		presentationBuilder: b, source: source, object: doc.Entity, kind: kind, titleField: b.cat.TitleField(doc.Entity),
		fields: []string{}, declared: map[string]bool{}, taskScope: scope,
	}
	if variant != nil && variant.Main != nil && doc.Entity == "Task" {
		c.taskScopes = doc.TaskFieldScopes
		// An intentionally empty task variant must not fall through to the
		// default renderer and reveal placements reserved for another list.
		c.hasNativeField = scope != "" || len(doc.TaskFieldScopes) > 0
	}
	c.variant = "standard"
	if kind == "detail" {
		c.variant = "full"
	}
	var tabs []cardTab
	if variant == nil {
		if doc.Blocks == nil && doc.Fields == nil {
			return SectionError("legacy_layout")
		}
		tab := cardTab{}
		section := c.section()
		if doc.Entity == "Task" {
			section.checkTaskControls(doc.Fields...)
			section.checkTaskControls(doc.Sidebar...)
			for _, block := range doc.Blocks {
				for _, row := range block.Rows {
					for _, column := range row.Columns {
						section.checkTaskControls(column.Fields...)
					}
				}
			}
		}
		limit := 2
		if kind == "detail" {
			limit = 4
		}
		for _, block := range doc.Blocks {
			group := layoutGroup("fields", block.Title)
			group.TitleKey = c.titleKey(block.Title, block.TitleKey)
			for _, row := range block.Rows {
				var names []string
				for _, col := range row.Columns {
					names = append(names, col.Fields...)
				}
				section.cardRows(&tab, &group, names, limit)
			}
			tab.Groups = append(tab.Groups, group)
		}
		if len(doc.Fields)+len(doc.Sidebar) > 0 {
			group := layoutGroup("fields", "")
			section.cardRows(&tab, &group, doc.Fields, 1)
			section.cardRows(&tab, &group, doc.Sidebar, 1)
			tab.Groups = append(tab.Groups, group)
		}
		if len(tab.Groups) > 0 {
			tabs = append(tabs, tab)
		}
	} else {
		var err error
		tabs, err = c.widgetTabs(*variant, doc.FormatVersion)
		if err != nil {
			return err
		}
	}
	if len(tabs) == 0 || len(c.fields) == 0 && !c.hasNativeField && !hasService(tabs) {
		c.warnLayout("legacy_placement_empty", "", "fields")
		return nil
	}
	// Before format 5 the v1 card renderer added the task resource service
	// automatically. Newer layouts can explicitly move it or leave it out.
	if doc.Entity == "Task" && doc.FormatVersion < 5 && kind != "create" {
		resources := layoutGroup("resources", "")
		if len(tabs[0].Sections) == 0 {
			tabs[0].Groups = append(tabs[0].Groups, resources)
		} else {
			tabs[0].addSection(cardSection{Columns: 1}, []cardGroup{resources})
		}
	}
	for _, tab := range tabs {
		tab.tileRecordInfo()
	}
	content, err := json.Marshal(tabs)
	if err != nil || len(content) > 1<<20 || len(c.fields) > 1000 {
		return SectionError("legacy_layout")
	}
	if scope != "" {
		kind = tasks.LayoutKey(kind, scope)
	}
	b.Layouts = append(b.Layouts, ImportedLayout{Object: doc.Entity, Kind: kind, Layout: records.Layout{
		Fields: c.fields, Revision: b.cat.Digest(), Content: content,
	}})
	return nil
}

func hasService(tabs []cardTab) bool {
	for _, tab := range tabs {
		for _, group := range tab.Groups {
			if group.Widget != "fields" && group.Widget != "relations" {
				return true
			}
		}
	}
	return false
}

func (b *presentationBuilder) viewLayout(doc oldLayout, shared *display) error {
	object := doc.Entity
	if doc.Kind == "kanban" {
		if len(doc.Fields) == 0 {
			return SectionError("legacy_layout")
		}
		extra := b.fieldList(object, doc.Fields, doc.Kind)
		shared.tab(object, "board")["extra"] = extra
		return nil
	}
	if doc.Blocks == nil && doc.TableColoring == nil {
		return SectionError("legacy_layout")
	}
	table := shared.tab(object, "table")
	var columns []records.ViewColumn
	seen := map[string]bool{}
	for _, block := range doc.Blocks {
		for _, row := range block.Rows {
			for _, col := range row.Columns {
				if col.Width != 0 && (col.Width < 40 || col.Width > 4096) {
					return SectionError("legacy_layout")
				}
				for _, name := range col.Fields {
					key := b.listColumn(object, name, doc.Kind)
					if key == "" {
						continue
					}
					if seen[key] {
						b.WarnAt("legacy_placement_duplicate", WarningLocation{Object: object, Section: doc.Kind, Field: name, Setting: "columns"})
						continue
					}
					seen[key] = true
					columns = append(columns, records.ViewColumn{Field: key, Width: col.Width})
				}
			}
		}
	}
	if len(columns) > 0 {
		table["columns"] = columns
	}
	if color := doc.TableColoring; color != nil {
		b.coloring(object, table, "tableColors", color)
	}
	return nil
}

// V1 rendered both outside the task template. Only the description carries
// over. Remove the old tag link before comparing the two layouts.
func fixedTaskField(item oldWidget) bool {
	return item.Field == "tags" || item.Field == "description" || item.Field == "descriptionMarkdown"
}

// Keep each distinct template in an ordinary shared document with its own
// field manifest. Never publish list IDs or the fields of other templates in
// the base layout. V1 only switched the main group, then applied field scopes
// to the entire card, including the sidebar and the other tabs.
func (b *presentationBuilder) taskLayouts(doc oldLayout, kind string, source oldVariant) error {
	templates := map[string][]oldWidget{}
	warn := func() {
		b.WarnAt("legacy_layout_task_template", WarningLocation{Object: "Task", Section: kind, Setting: "taskListTemplates"})
	}
	if configured(source.TaskListTemplates) && json.Unmarshal(source.TaskListTemplates, &templates) != nil {
		warn()
		templates = map[string][]oldWidget{}
	}
	scopes := doc.TaskFieldScopes
	main := *source.Main
	used := map[string]bool{}
	if doc.FormatVersion == 4 {
		var mark func([]oldWidget)
		mark = func(items []oldWidget) {
			for _, item := range items {
				used[item.Field] = true
				mark(item.Children)
			}
		}
		mark(source.LeftWidgets)
		for _, section := range source.Tabs {
			mark(section.Widgets)
		}
	}
	var common []oldWidget
	collect := func(items []oldWidget) {
		for _, item := range items {
			scope := scopes[item.Field]
			commonField := scope != "" || fixedTaskField(item)
			if item.Kind == "field" && commonField && item.Field != "tags" && !used[item.Field] {
				used[item.Field] = true
				common = append(common, item)
			}
		}
	}
	collect(main.Children)
	for _, key := range slices.Sorted(maps.Keys(templates)) {
		collect(templates[key])
	}
	inherit := func(items []oldWidget) []oldWidget {
		out := slices.DeleteFunc(slices.Clone(items), fixedTaskField)
		have := map[string]bool{}
		var y float64
		for _, item := range out {
			have[item.Field] = true
			y = max(y, item.Y+item.Height)
		}
		for _, item := range common {
			if !have[item.Field] {
				item.Y = y
				y += item.Height
				out = append(out, item)
			}
		}
		return out
	}
	main.Children = inherit(main.Children)
	source.Main = &main
	start := len(b.Layouts)
	if err := b.storeCard("Task", doc, kind, &source, ""); err != nil {
		return err
	}
	keys := map[string]bool{}
	for key := range templates {
		if tasks.LayoutKey(kind, key) == "" {
			warn()
			continue
		}
		keys[key] = true
	}
	for _, scope := range scopes {
		if tasks.LayoutKey(kind, scope) != "" {
			keys[scope] = true
		}
	}
	remaining := records.MaxViewsPerScope - 3 // reserve compact, detail and create
	for _, layout := range b.Layouts {
		if layout.Object == "Task" && layout.Kind != "compact" && layout.Kind != "detail" && layout.Kind != "create" {
			remaining--
		}
	}
	for _, scope := range slices.Sorted(maps.Keys(keys)) {
		if remaining <= 0 {
			warn()
			break
		}
		variant := source
		if items, ok := templates[scope]; ok {
			group := main
			group.Children = inherit(items)
			variant.Main = &group
		}
		before := len(b.Layouts)
		if err := b.storeCard("Task", doc, kind, &variant, scope); err != nil {
			return err
		}
		if len(b.Layouts) == before {
			warn()
			continue
		}
		if before > start && bytes.Equal(b.Layouts[start].Layout.Content, b.Layouts[before].Layout.Content) {
			b.Layouts = b.Layouts[:before]
			continue
		}
		remaining--
	}
	return nil
}

func (c *cardBuilder) widgetTabs(source oldVariant, version int) ([]cardTab, error) {
	if len(source.Tabs) == 0 {
		return nil, SectionError("legacy_layout")
	}
	byID := map[string]oldSection{}
	var ids []string
	for _, section := range source.Tabs {
		if section.ID == "" || byID[section.ID].ID != "" {
			return nil, SectionError("legacy_layout")
		}
		byID[section.ID] = section
		ids = append(ids, section.ID)
	}
	if version == 4 {
		source.CardTabs = []oldCardTab{{SectionIDs: ids}}
	}
	var tabs []cardTab
	for i, page := range source.CardTabs {
		tab := cardTab{Title: page.Title, TitleKey: c.titleKey(page.Title, page.TitleKey), Start: page.ID != "" && source.StartCardTab == page.ID}
		if i == 0 {
			var main []cardGroup
			if source.Main != nil {
				main = c.widgetSection([]oldWidget{*source.Main})
			} else if len(source.Left) > 0 {
				group := layoutGroup("fields", "")
				left := cardTab{}
				section := c.section()
				if c.object == "Task" {
					section.checkTaskControls(source.Left...)
				}
				section.cardRows(&left, &group, source.Left, 1)
				main = left.Groups
				if len(group.Rows) > 0 {
					main = append(main, group)
				}
			}
			if len(main) > 0 {
				tab.addSection(cardSection{Columns: 1}, main)
			}
			if extra := c.widgetSection(source.LeftWidgets); len(extra) > 0 {
				tab.addSection(cardSection{TitleKey: "details", Columns: 1}, extra)
			}
		}
		for _, key := range page.SectionIDs {
			section, ok := byID[key]
			if !ok {
				return nil, SectionError("legacy_layout")
			}
			delete(byID, key)
			ordered, ok := widgetOrder(section)
			if !ok {
				return nil, SectionError("legacy_layout")
			}
			groups := c.widgetSection(ordered...)
			if len(groups) == 0 {
				groups = append(groups, layoutGroup("fields", ""))
			}
			tab.addSection(cardSection{Title: section.Title, TitleKey: c.titleKey(section.Title, section.TitleKey), Columns: 1,
				Collapsed: section.ExpandedOnOpen != nil && !*section.ExpandedOnOpen}, groups)
		}
		for _, service := range page.Services {
			// The old default included all services even when the object
			// renderer never displayed them. Only project applicable slots.
			var group cardGroup
			switch service {
			case "tasks":
				if c.object == "Task" {
					continue
				}
				group = layoutGroup("tasks", "")
			case "subtasks":
				if c.object != "Task" {
					continue
				}
				group = layoutGroup("tasks", "")
			case "dependencies":
				if c.object != "Task" {
					continue
				}
				group = layoutGroup("relations", "")
				c.section().fieldRows(&group, []string{"predecessors", "successors"}, 1)
			case "files", "history", "comments":
				group = layoutGroup(service, "")
			case "bookingAccess":
				if c.object != "PlanningResource" {
					continue
				}
				group = layoutGroup("fields", "")
				var fields []string
				for _, field := range []string{"allBookingUsers", "bookingUsers", "allManagers", "managers"} {
					if !c.declared[field] {
						fields = append(fields, field)
					}
				}
				c.section().fieldRows(&group, fields, 1)
				if len(group.Rows) == 0 {
					continue
				}
			case "resources":
				if c.object != "Task" {
					continue
				}
				group = layoutGroup("resources", "")
			case "resourceLoad":
				if c.object == "PlanningResource" {
					c.warnLayout("legacy_layout_resources", "", service)
				}
				continue
			default:
				c.warnLayout("legacy_layout_service", "", "services")
				continue
			}
			tab.addSection(cardSection{Columns: 1}, []cardGroup{group})
		}
		// An empty page can still be the named start page. The native
		// document requires one group in each tab, even without any rows.
		if len(tab.Groups) == 0 {
			tab.addSection(cardSection{Columns: 1}, []cardGroup{layoutGroup("fields", "")})
		}
		tabs = append(tabs, tab)
	}
	if len(byID) != 0 {
		return nil, SectionError("legacy_layout")
	}
	return tabs, nil
}

func widgetOrder(section oldSection) ([][]oldWidget, bool) {
	var rows [][]oldWidget
	if section.Rows != nil {
		widgets := map[string]oldWidget{}
		for _, item := range section.Widgets {
			if item.ID == "" || widgets[item.ID].ID != "" {
				return nil, false
			}
			widgets[item.ID] = item
		}
		for _, src := range section.Rows {
			var row []oldWidget
			for _, id := range src.WidgetIDs {
				item, ok := widgets[id]
				if !ok {
					return nil, false
				}
				row = append(row, item)
				delete(widgets, id)
			}
			rows = append(rows, row)
		}
		return rows, len(widgets) == 0
	}
	ordered := slices.Clone(section.Widgets)
	slices.SortStableFunc(ordered, func(left, right oldWidget) int {
		return cmp.Or(cmp.Compare(left.Y, right.Y), cmp.Compare(left.X, right.X))
	})
	for i, item := range ordered {
		if i == 0 || ordered[i-1].Y != item.Y {
			rows = append(rows, nil)
		}
		n := len(rows) - 1
		rows[n] = append(rows[n], item)
	}
	return rows, true
}

func (c *cardBuilder) labelWidth(field string, width int) int {
	if width == 0 {
		return 0
	}
	if width < 64 || width > 320 {
		c.warnLayout("legacy_placement_size", field, "labelWidth")
	}
	return min(max(64, width), 320)
}

func (c *sectionBuilder) widgets(row []oldWidget) []cardGroup {
	var groups []cardGroup
	fields := layoutGroup("fields", "")
	var names []string
	flush := func() {
		if len(names) == 0 {
			return
		}
		fields.Rows = append(fields.Rows, names)
		groups = append(groups, fields)
		names = nil
		fields = layoutGroup("fields", "")
	}
	for _, item := range row {
		switch item.Kind {
		case "field", "relation":
			if c.object == "Task" && item.Field == "contexts" {
				if c.skipField(item.Field) {
					continue
				}
				if c.placed[item.Field] {
					c.warnLayout("legacy_placement_duplicate", item.Field, "fields")
					continue
				}
				c.placed[item.Field] = true
				if item.View != nil || item.MiniTable != nil {
					c.warnLayout("legacy_layout_relation", item.Field, "view")
				}
				flush()
				group := layoutGroup("taskContexts", item.Title)
				group.HideTitle = item.HideTitle
				groups = append(groups, group)
				continue
			}
			name := c.accept(item.Field)
			if name == "" {
				continue
			}
			_, kind, _ := c.cat.RecordField(c.object, name)
			settings := cardPlacement{Title: item.Title, LabelWidth: c.labelWidth(item.Field, item.LabelWidth), Units: item.WidthUnits}
			if settings.Units < 0 || settings.Units > 8 {
				settings.Units = 0
				c.warnLayout("legacy_placement_size", item.Field, "widthUnits")
			}
			if item.LabelPosition == "top" {
				settings.Style = "tile"
			}
			if item.LabelPosition == "left" || item.Height == 0.5 {
				settings.Style = "linear"
			}
			if kind.Relation == "many" || kind.Relation == "parents" {
				c.relationPlacement(name, item, &settings)
			} else if item.View != nil || item.MiniTable != nil {
				c.warnLayout("legacy_layout_relation", item.Field, "view")
			}
			if item.Kind == "relation" && kind.Relation != "" {
				flush()
				fields = layoutGroup("relations", item.Title)
				fields.HideTitle = item.HideTitle
			}
			names = append(names, name)
			if settings.configured() {
				if fields.Settings == nil {
					fields.Settings = map[string]cardPlacement{}
				}
				fields.Settings[name] = settings
			}
			if item.Kind == "relation" {
				flush()
			}
		case "group":
			flush()
			group := layoutGroup("fields", item.Title)
			group.HideTitle = item.HideTitle
			if item.LabelPosition == "top" {
				group.Style = "tile"
			}
			lines, _ := widgetOrder(oldSection{Widgets: item.Children})
			for _, line := range lines {
				for _, part := range c.widgets(line) {
					if part.Widget != "fields" || part.Title != "" {
						if len(group.Rows) > 0 {
							groups = append(groups, group)
							group = layoutGroup("fields", "")
						}
						groups = append(groups, part)
						continue
					}
					if len(group.Rows) == 0 && item.LabelWidth != 0 {
						group.LabelWidth = c.labelWidth("", item.LabelWidth)
					}
					group.Rows = append(group.Rows, part.Rows...)
					if len(part.Settings) > 0 {
						if group.Settings == nil {
							group.Settings = map[string]cardPlacement{}
						}
						for key, setting := range part.Settings {
							group.Settings[key] = setting
						}
					}
				}
			}
			if len(group.Rows) > 0 {
				groups = append(groups, group)
			}
		case "actions":
			flush()
			groups = append(groups, layoutGroup("recordActions", item.Title))
		case "analytics":
			group, warning := c.analyticsGroup(item)
			if warning != "" {
				c.warnLayout(warning, "", "analytics")
			}
			if group.Widget != "" {
				flush()
				groups = append(groups, group)
			}
		default:
			c.warnLayout("legacy_layout_widget", "", "widgets")
		}
	}
	flush()
	return groups
}
