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
	Layouts       []ImportedLayout
	Preferences   []ImportedPreferences
	Favorites     []ImportedFavorite
	Notifications []ImportedNotice
	Views         []ImportedView
	ViewFavorites []ImportedStar
	Seen          []ImportedAssignment
	TaskOrder     map[string]int64
	Warnings      []string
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
	Presentation
	cat           *metadata.Catalog
	tableCatalogs map[string]oldTableCatalog
}

func (b *presentationBuilder) warn(code string) {
	if !slices.Contains(b.Warnings, code) {
		b.Warnings = append(b.Warnings, code)
	}
}

func parsePresentation(raw []byte, target any) bool {
	if _, err := jsonutil.ParseValue(raw); err != nil {
		return false
	}
	return json.Unmarshal(raw, target) == nil
}

type localeSource struct {
	Common   map[string]string `json:"common"`
	Entities map[string]struct {
		Singular string            `json:"singular"`
		Plural   string            `json:"plural"`
		Fields   map[string]string `json:"fields"`
	} `json:"entities"`
}

// TranslateObjects runs before manager validation so that labels and fields
// introduced by the same archive have a single metadata revision.
func TranslateObjects(current *metadata.Catalog, changes map[string]json.RawMessage, sections map[string][]byte) error {
	data, selected := sections["translations"]
	if !selected {
		return nil
	}
	var locales map[string]localeSource
	if current == nil || !parsePresentation(data, &locales) || locales == nil {
		return SectionError("legacy_translation")
	}
	defs := current.Definitions()
	for _, locale := range []string{"en", "ru"} {
		for _, original := range slices.Sorted(maps.Keys(locales[locale].Entities)) {
			source := locales[locale].Entities[original]
			key := DestinationObject(original)
			if !metadata.ValidObjectKey(key) {
				return SectionError("legacy_translation")
			}
			var obj metadata.Object
			if pending, ok := changes[key]; ok {
				if json.Unmarshal(pending, &obj) != nil {
					return SectionError("legacy_translation")
				}
			} else {
				if !current.HasRecordObject(key) || !current.InstanceObject(key) {
					continue
				}
				obj = defs.Objects[key]
			}
			if current.HasRecordObject(key) && (!current.ObjectAccess(key).Open || !current.ObjectSetting(key, "/settings/translations").Editable) {
				continue
			}
			if obj.Settings == nil {
				obj.Settings = map[string]json.RawMessage{}
			}
			messages := map[string]metadata.Translation{}
			old := obj.Settings["translations"]
			if len(old) > 0 && (json.Unmarshal(old, &messages) != nil || messages == nil) {
				return SectionError("legacy_translation")
			}
			before := entityJSON(messages)
			text := messages[locale]
			if text.Label == "" {
				text.Label = source.Singular
			}
			if text.PluralLabel == "" {
				text.PluralLabel = source.Plural
			}
			if text.Fields == nil {
				text.Fields = map[string]string{}
			}
			for _, name := range slices.Sorted(maps.Keys(source.Fields)) {
				field, caption := DestinationField(original, name), source.Fields[name]
				if _, ok := obj.Fields[field]; ok && text.Fields[field] == "" {
					text.Fields[field] = caption
				}
			}
			if text.Label == "" && text.PluralLabel == "" && len(text.Fields) == 0 {
				continue
			}
			messages[locale] = text
			next := entityJSON(messages)
			if string(next) == string(before) {
				continue
			}
			obj.Settings["translations"] = next
			changes[key] = entityJSON(obj)
		}
	}
	return nil
}

func (b *presentationBuilder) checkTranslations(data []byte) error {
	var locales map[string]localeSource
	if !parsePresentation(data, &locales) || locales == nil {
		return SectionError("legacy_translation")
	}
	for lang, source := range locales {
		if len(source.Common) > 0 || lang != "ru" && lang != "en" {
			b.warn("legacy_ui_translation")
		}
		for object, item := range source.Entities {
			text := b.cat.Translations(DestinationObject(object))[lang]
			if item.Singular != "" && item.Singular != text.Label || item.Plural != "" && item.Plural != text.PluralLabel {
				b.warn("legacy_ui_translation")
			}
			for key, name := range item.Fields {
				if name != text.Fields[DestinationField(object, key)] {
					b.warn("legacy_ui_translation")
				}
			}
		}
	}
	return nil
}

func ConvertPresentation(candidate *metadata.Catalog, sections map[string][]byte) (Presentation, error) {
	if candidate == nil {
		return Presentation{}, SectionError("legacy_presentation")
	}
	b := presentationBuilder{cat: candidate}
	shared := newDisplay("")
	if err := b.objectViews(sections, shared); err != nil {
		return Presentation{}, err
	}
	keys := slices.Sorted(maps.Keys(sections))
	if err := b.layouts(keys, sections, shared); err != nil {
		return Presentation{}, err
	}
	for _, key := range keys {
		data := sections[key]
		var err error
		switch {
		case key == "navigation":
			err = b.menu(data, shared, sections)
		case key == "settings":
			err = b.boardSettings(data, shared)
		case key == "translations":
			err = b.checkTranslations(data)
		}
		if err != nil {
			return Presentation{}, err
		}
	}
	if data, ok := sections["instancePreferences"]; ok {
		var err error
		shared.defaults, err = preferenceOverrides(data, false)
		if err != nil {
			return Presentation{}, err
		}
	}
	// Shared dashboards may refer to a public filter from the preferences
	// supplement. Resolve those references before materializing the dashboard.
	if data, ok := sections["preferences"]; ok {
		if err := b.personal(data, sections, shared); err != nil {
			return Presentation{}, err
		}
	}
	personal := b.Preferences
	b.Preferences = nil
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
	b.Preferences = append(b.Preferences, personal...)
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
				b.warn("legacy_ui_preference")
				continue
			}
		case "section":
		default:
			return SectionError("legacy_presentation")
		}
		if seen[entry.ID] {
			b.warn("legacy_ui_preference")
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
