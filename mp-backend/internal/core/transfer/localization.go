package transfer

import (
	"cmp"
	"encoding/json"
	"maps"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/utils/jsonutil"
)

var legacyLanguageTag = regexp.MustCompile(`(?i)^(ru|en)(?:-[a-z0-9]{2,8}){0,2}$`)

func legacyLocale(tag string) string {
	if !legacyLanguageTag.MatchString(tag) {
		return ""
	}
	return strings.ToLower(tag[:2])
}

type localeSource struct {
	Common   map[string]string         `json:"common"`
	Entities map[string]entityCaptions `json:"entities"`
}

type entityCaptions struct {
	Singular string            `json:"singular"`
	Plural   string            `json:"plural"`
	Fields   map[string]string `json:"fields"`
}

type captionKey struct{ object, kind, field string }

type captionChoice struct {
	text string
	base bool
}

// V1 stored per-installation overrides by language tag. Merge each caption
// independently. An explicit base language wins. Conflicting regional values
// without a base have no unique counterpart and cannot be selected by order.
func legacyTranslations(sections map[string][]byte, warn func(string)) (map[string]localeSource, error) {
	var raw map[string]localeSource
	if data, ok := sections["translations"]; ok && (!parsePresentation(data, &raw) || raw == nil) {
		return nil, SectionError("legacy_translation")
	}
	captions := map[string]map[captionKey]captionChoice{"ru": {}, "en": {}}
	for tag, source := range raw {
		lang := legacyLocale(tag)
		if lang == "" {
			if len(source.Common) > 0 || len(source.Entities) > 0 {
				warn("legacy_ui_language")
			}
			continue
		}
		add := func(key captionKey, text string) {
			if text == "" {
				return
			}
			next := captionChoice{text, strings.EqualFold(tag, lang)}
			before, exists := captions[lang][key]
			if exists && before.text != text {
				warn("legacy_ui_language_conflict")
				if before.base == next.base {
					next.text = ""
				}
			}
			if !exists || next.base || !before.base {
				captions[lang][key] = next
			}
		}
		for key, text := range source.Common {
			add(captionKey{kind: "common", field: key}, text)
		}
		for object, entry := range source.Entities {
			if !metadata.ValidObjectKey(DestinationObject(object)) {
				return nil, SectionError("legacy_translation")
			}
			add(captionKey{object: object, kind: "singular"}, entry.Singular)
			add(captionKey{object: object, kind: "plural"}, entry.Plural)
			for field, label := range entry.Fields {
				add(captionKey{object, "field", field}, label)
			}
		}
	}
	locales := map[string]localeSource{}
	for lang, choices := range captions {
		dst := localeSource{Common: map[string]string{}, Entities: map[string]entityCaptions{}}
		for key, choice := range choices {
			if choice.text == "" {
				continue
			}
			if key.kind == "common" {
				dst.Common[key.field] = choice.text
				continue
			}
			if utf8.RuneCountInString(choice.text) > 512 {
				warn("legacy_ui_caption_length")
				continue
			}
			entry := dst.Entities[key.object]
			switch key.kind {
			case "singular":
				entry.Singular = choice.text
			case "plural":
				entry.Plural = choice.text
			case "field":
				if entry.Fields == nil {
					entry.Fields = map[string]string{}
				}
				entry.Fields[key.field] = choice.text
			}
			dst.Entities[key.object] = entry
		}
		locales[lang] = dst
	}
	if err := legacyFieldLabels(locales, sections); err != nil {
		return nil, err
	}
	for _, source := range locales {
		if len(source.Common) > 0 {
			warn("legacy_ui_messages")
		}
	}
	return locales, nil
}

// TranslateObjects runs before manager validation so that labels and fields
// introduced by the same archive have a single metadata revision.
func TranslateObjects(current *metadata.Catalog, changes map[string]json.RawMessage, sections map[string][]byte) error {
	locales, err := legacyTranslations(sections, func(string) {})
	if err != nil || current == nil {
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

func (b *presentationBuilder) checkTranslations(sections map[string][]byte) error {
	locales, err := legacyTranslations(sections, b.warn)
	if err != nil {
		return err
	}
	for lang, source := range locales {
		for object, item := range source.Entities {
			key := DestinationObject(object)
			loc := WarningLocation{Object: object, Section: "translations", Setting: lang}
			if !b.cat.HasRecordObject(key) {
				b.WarnAt("legacy_ui_translation", loc)
				continue
			}
			text := b.cat.Translations(key)[lang]
			if item.Singular != "" && item.Singular != text.Label || item.Plural != "" && item.Plural != text.PluralLabel {
				b.WarnAt("legacy_ui_caption_kept", loc)
			}
			for field, name := range item.Fields {
				target := DestinationField(object, field)
				loc.Field = field
				if name == text.Fields[target] {
					continue
				}
				if _, _, ok := b.cat.RecordField(key, target); ok {
					b.WarnAt("legacy_ui_caption_kept", loc)
				} else if role := b.pipelines[object].replacedFieldRole(field); role != "" {
					if name != legacyPipelineCaptions[lang][role] {
						b.WarnAt("legacy_pipeline_presentation", loc)
					}
				} else {
					b.WarnAt("legacy_ui_translation", loc)
				}
			}
		}
	}
	return nil
}

// These are v1 catalog data for objects restored as ordinary CRM definitions.
// Core objects have their own protected metadata and client translations.
var legacyObjectCaptions = map[string]map[string]entityCaptions{
	"en": {
		"Contact": {"Contact", "Contacts", map[string]string{"name": "Name"}},
		"Tag":     {"Tag", "Tags", map[string]string{"name": "Name", "color": "Color", "isPrivate": "Private", "owner": "Owner"}},
	},
	"ru": {
		"Contact": {"Контакт", "Контакты", map[string]string{"name": "Имя"}},
		"Tag":     {"Тег", "Теги", map[string]string{"name": "Название", "color": "Цвет", "isPrivate": "Приватный", "owner": "Владелец"}},
	},
}

// V1 wrote these labels into translations when adding a pipeline. Only
// exact matches are generated defaults, even for custom field keys.
var legacyPipelineCaptions = map[string]map[string]string{
	"en": {"model": "Pipeline", "enteredAt": "Stage entry time", "duration": "Time in stage"},
	"ru": {"model": "Пайплайн", "enteredAt": "Дата входа на стадию", "duration": "Время на стадии"},
}

var legacyScheduleCaptions = map[string]map[string]string{
	"en": {"ui.scheduleStart": "Start", "ui.scheduleEnd": "End", "ui.scheduleDuration": "Duration", "ui.scheduleAllDay": "All day", "ui.scheduleDeadline": "Deadline"},
	"ru": {"ui.scheduleStart": "Начало", "ui.scheduleEnd": "Окончание", "ui.scheduleDuration": "Длительность", "ui.scheduleAllDay": "Весь день", "ui.scheduleDeadline": "Крайний срок"},
}

func legacyFieldLabels(locales map[string]localeSource, sections map[string][]byte) error {
	used := map[string]map[string]bool{"ru": {}, "en": {}}
	for section, raw := range sections {
		object, ok := strings.CutPrefix(section, "entity:")
		if !ok || factoryObject(object) {
			continue
		}
		doc, err := jsonutil.ParseObject(raw)
		if err != nil {
			return SectionError("legacy_translation")
		}
		fields := property(doc, "fields")
		roles := scheduleLabels(doc)
		for lang, locale := range locales {
			defaults, known := legacyObjectCaptions[lang][object]
			if !known && len(roles) == 0 {
				continue
			}
			current := locale.Entities[object]
			current.Singular = cmp.Or(current.Singular, defaults.Singular)
			current.Plural = cmp.Or(current.Plural, defaults.Plural)
			if current.Fields == nil {
				current.Fields = map[string]string{}
			}
			for field, caption := range defaults.Fields {
				if fields[field] != nil && current.Fields[field] == "" {
					current.Fields[field] = caption
				}
			}
			for field, key := range roles {
				if fields[field] == nil || current.Fields[field] != "" {
					continue
				}
				caption := locale.Common[key]
				if caption != "" && utf8.RuneCountInString(caption) <= 512 {
					used[lang][key] = true
				} else {
					caption = legacyScheduleCaptions[lang][key]
				}
				current.Fields[field] = caption
			}
			if current.Singular != "" || current.Plural != "" || len(current.Fields) > 0 {
				locale.Entities[object] = current
			}
		}
	}
	for lang, keys := range used {
		for key := range keys {
			delete(locales[lang].Common, key)
		}
	}
	return nil
}

// V1 generated schedule labels from the configured roles, independently of
// the field names. A dedicated schedule takes precedence over the calendar.
func scheduleLabels(doc map[string]any) map[string]string {
	if doc["serviceManaged"] == true || doc["persistence"] != nil && doc["persistence"] != "physical" {
		return nil
	}
	ui := property(doc, "ui")
	var roles map[string]any
	if schedule := property(ui, "schedule"); schedule != nil {
		roles = property(schedule, "mapping")
	} else if calendar := property(property(ui, "recordViews"), "calendar"); calendar["enabled"] == true {
		roles = calendar
	}
	// Match the old precedence if a deadline doubles as another role.
	labels := map[string]string{}
	labels[stringValue(roles, "startField")] = "ui.scheduleStart"
	labels[stringValue(roles, "endField")] = "ui.scheduleEnd"
	labels[stringValue(roles, "allDayField")] = "ui.scheduleAllDay"
	labels[stringValue(roles, "durationField")] = "ui.scheduleDuration"
	labels[stringValue(ui, "taskDeadlineField")] = "ui.scheduleDeadline"
	delete(labels, "")
	return labels
}
