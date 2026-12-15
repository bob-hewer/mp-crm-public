package transfer

import (
	"encoding/json"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/gofrs/uuid/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// Presentation contains only the data accepted by current owners. The archive
// itself and unrecognized settings never enter an opaque preference document.
type Presentation struct {
	BoardPositions []BoardPosition
	Layouts        []ImportedLayout
	Preferences    []ImportedPreferences
	Favorites      []ImportedFavorite
	Notifications  []ImportedNotice
	Views          []ImportedView
	ViewFavorites  []ImportedStar
	Seen           []ImportedAssignment
	TaskOrder      map[string]int64
	warningReport
}
type ImportedLayout struct {
	Object, Kind string
	Layout       records.Layout
}
type ImportedPreferences struct {
	Section preferences.Section
	User    string
	Values  preferences.Values
}
type ImportedFavorite struct{ User, Object, Record string }
type ImportedNotice struct {
	ImportedFavorite
	ID, Category    string
	Created         time.Time
	Read, Dismissed *time.Time
}
type ImportedView struct {
	Object, Owner, ID string
	Spec              records.ViewSpec
}
type ImportedStar struct{ User, View string }
type ImportedAssignment struct{ User, Task string }

type presentationBuilder struct {
	tags      legacyTags
	pipelines map[string]*pipelineOwner
	Presentation
	cat              *metadata.Catalog
	identities       map[string]string
	viewLinks        map[string]bool
	tableCatalogs    map[string]oldTableCatalog
	listColumns      map[string][]records.ViewColumn
	relatedDefaults  map[relationScope]*expandedDefaults
	personalTables   map[relationScope][]personalTable
	personalDisplays []*display
	relatedViews     map[string]oldRelatedViews
}

func (b *presentationBuilder) warn(code string) {
	b.Warn(code)
}

func parsePresentation(raw []byte, target any) bool {
	if _, err := jsonutil.ParseValue(raw); err != nil {
		return false
	}
	return json.Unmarshal(raw, target) == nil
}

func ConvertPresentation(candidate *metadata.Catalog, sections map[string][]byte) (Presentation, error) {
	return (&RestorePlan{Sections: sections}).ConvertPresentation(candidate)
}

func (plan *RestorePlan) ConvertPresentation(candidate *metadata.Catalog) (Presentation, error) {
	if candidate == nil {
		return Presentation{}, SectionError("legacy_presentation")
	}
	sections := plan.Sections
	b := presentationBuilder{cat: candidate, tags: plan.tags, identities: plan.Identities, viewLinks: map[string]bool{}}
	b.pipelines = map[string]*pipelineOwner{}
	for section, raw := range sections {
		if object, ok := strings.CutPrefix(section, "pipeline:"); ok {
			owner, err := readPipeline(object, raw)
			if err != nil {
				return Presentation{}, err
			}
			b.pipelines[object] = owner
		}
	}
	shared := newDisplay("")
	if err := b.objectViews(sections, shared); err != nil {
		return Presentation{}, err
	}
	if data, ok := sections["instancePreferences"]; ok {
		var err error
		shared.defaults, err = preferenceOverrides(data, false)
		if err != nil {
			return Presentation{}, err
		}
		if plan.Identities != nil {
			restoreAppearanceDefaults(shared.defaults)
		}
	}
	b.relatedDefaults = map[relationScope]*expandedDefaults{}
	for name, raw := range property(shared.defaults, "records") {
		settings, _ := raw.(map[string]any)
		b.readRelatedTables(DestinationObject(name), settings, nil)
	}
	b.personalTables = map[relationScope][]personalTable{}
	keys := slices.Sorted(maps.Keys(sections))
	cards, err := b.readLayouts(keys, sections, shared)
	if err != nil {
		return Presentation{}, err
	}
	// V1 widgets without explicit fields use the published list, independent
	// of the viewer's personal selection or the workspace column defaults.
	b.listColumns = map[string][]records.ViewColumn{}
	for object, tabs := range shared.tabs {
		b.listColumns[object], _ = tabs["table"]["columns"].([]records.ViewColumn)
	}
	// A board which has never been reordered has no position rows. Its
	// creation-time order still applies even without a settings supplement.
	if err := b.boardSettings(shared, sections); err != nil {
		return Presentation{}, err
	}
	for _, key := range keys {
		data := sections[key]
		var err error
		switch {
		case key == "navigation":
			err = b.menu(data, shared, sections)
		case key == "translations":
			err = b.checkTranslations(sections)
		}
		if err != nil {
			return Presentation{}, err
		}
	}
	// Shared dashboards and card analytics may refer to public filters from
	// the preferences supplement. Bind those before materializing widgets.
	if data, ok := sections["preferences"]; ok {
		if err := b.personal(data, sections, shared); err != nil {
			return Presentation{}, err
		}
	}
	for _, doc := range cards {
		if err := b.cardLayout(doc, sections); err != nil {
			return Presentation{}, err
		}
	}
	for scope, defaults := range b.relatedDefaults {
		if !defaults.used {
			b.WarnAt("legacy_relation_view", WarningLocation{Object: scope.object, Section: "detail", Setting: "relatedTables"})
		}
	}
	for scope, entries := range b.personalTables {
		for range entries {
			b.WarnAt("legacy_relation_personal", WarningLocation{Object: scope.object, Section: "detail", Setting: "relatedTables"})
		}
	}
	if err := b.preferenceScope(shared, shared.defaults); err != nil {
		return Presentation{}, err
	}
	if len(shared.globalCalendar) > 0 && shared.workspace["calendar"] == nil {
		if err := b.calendarOptions(shared, []byte(`{"objects":[]}`)); err != nil {
			return Presentation{}, err
		}
	}
	if err := b.addDisplay(shared); err != nil {
		return Presentation{}, err
	}
	for _, d := range b.personalDisplays {
		if err := b.addDisplay(d); err != nil {
			return Presentation{}, err
		}
	}
	b.sortLocations()
	slices.Sort(b.Warnings)
	return b.Presentation, nil
}

type menuEntry struct {
	ID     string  `json:"id"`
	Kind   string  `json:"kind"`
	Label  string  `json:"label,omitempty"`
	Parent *string `json:"parentId"`
	Object string  `json:"objectKey,omitempty"`
	Icon   string  `json:"icon,omitempty"`
	Color  string  `json:"color,omitempty"`
	Target string  `json:"target,omitempty"`
	Hidden bool    `json:"hidden,omitempty"`
}

var menuColor = regexp.MustCompile("^#[a-fA-F0-9]{6}$")
var menuURL = regexp.MustCompile(`(?i)^(?:https?://|mailto:|tel:|/crm(?:/|$|\?|#))`)

func menuID(id string) string {
	if records.ValidID(id) {
		return id
	}
	// Old menu identifiers may be author-defined slugs. Reuse the same mapping
	// for sidebar disclosure preferences even when navigation is not selected.
	return uuid.NewV5(uuid.NamespaceURL, "mpcrm/navigation/"+id).String()
}
func (b *presentationBuilder) menu(raw []byte, prefs *display, sections map[string][]byte) error {
	var items []menuEntry
	if !parsePresentation(raw, &items) {
		return SectionError("legacy_presentation")
	}
	if items == nil {
		return nil
	}
	parents := map[string]bool{}
	ids := map[string]bool{}
	for _, item := range items {
		if item.ID == "" || ids[item.ID] {
			return SectionError("legacy_presentation")
		}
		ids[item.ID] = true
		if item.Kind == "folder" {
			parents[item.ID] = true
		}
	}
	result := make([]menuEntry, 0, len(items))
	seen := map[string]bool{}
	for _, item := range items {
		if item.Parent != nil {
			if !parents[*item.Parent] || item.Kind == "section" || item.Kind == "folder" {
				return SectionError("legacy_presentation")
			}
			id := menuID(*item.Parent)
			item.Parent = &id
		}
		entry := menuEntry{ID: menuID(item.ID), Kind: item.Kind, Label: strings.TrimSpace(item.Label), Parent: item.Parent}
		if entry.Label == "" && item.Kind != "object" {
			return SectionError("legacy_presentation")
		}
		switch item.Kind {
		case "object":
			if legacyTagObject(item.Object) {
				continue
			}
			item.Object = DestinationObject(item.Object)
			if !b.cat.HasRecordObject(item.Object) {
				return SectionError("legacy_presentation")
			}
			entry.ID, entry.Object = "object-"+item.Object, item.Object
			if entry.Label == item.Object {
				entry.Label = ""
			}
		case "folder":
			entry.Icon, entry.Color = item.Icon, item.Color
			if entry.Icon == "" {
				entry.Icon = "folder"
			}
			if entry.Color == "" {
				entry.Color = "#71717a"
			}
			if !menuColor.MatchString(entry.Color) {
				return SectionError("legacy_presentation")
			}
		case "link":
			entry.Target = item.Target
			if !menuURL.MatchString(entry.Target) {
				b.warn("legacy_menu_link")
				continue
			}
		case "section":
		default:
			return SectionError("legacy_presentation")
		}
		if seen[entry.ID] {
			b.warn("legacy_menu_duplicate")
			continue
		}
		seen[entry.ID] = true
		result = append(result, entry)
	}
	// An explicit old menu omitted hidden objects. Mark just those old
	// objects hidden so the shell still discovers newly installed ones.
	for _, key := range slices.Sorted(maps.Keys(sections)) {
		name, entity := strings.CutPrefix(key, "entity:")
		if !entity {
			continue
		}
		object := DestinationObject(name)
		id := "object-" + object
		if seen[id] || !b.cat.HasRecordObject(object) {
			continue
		}
		seen[id] = true
		result = append(result, menuEntry{ID: id, Kind: "object", Object: object, Hidden: true})
	}
	prefs.workspace["navigation"] = entityJSON(result)
	return nil
}
