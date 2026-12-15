package transfer

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

func TestLegacyTheme(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	admin := records.NewID()
	plan := RestorePlan{Identities: map[string]string{records.NewID(): admin}, Sections: map[string][]byte{
		"instancePreferences": []byte(`{"theme":"light","accentColor":"#14B8A6"}`),
		"preferences": entityJSON(map[string]any{"mp_user_preference/1": map[string]string{
			"user_id": admin, "values_json": `{"scopes":{"global":{"theme":"dark","accentColor":"#7dd3fc"},"localization":{"language":"EN-us"}}}`,
		}}),
	}}
	result, err := plan.ConvertPresentation(cat)
	if err != nil || len(result.Preferences) != 4 || !slices.Equal(result.Warnings, []string{"legacy_ui_palette"}) {
		t.Fatal(err, result)
	}
	defaults, workspace := result.Preferences[0], result.Preferences[1]
	personal, override := result.Preferences[2], result.Preferences[3]
	if defaults.Section != preferences.Theme || defaults.User != "" || string(defaults.Values["locale"]) != `"ru"` ||
		string(defaults.Values["mode"]) != `"light"` || string(workspace.Values["timeZone"]) != `"UTC"` ||
		string(workspace.Values["accentColor"]) != `"teal"` || personal.User != admin || string(personal.Values["mode"]) != `"dark"` ||
		string(personal.Values["locale"]) != `"en"` || override.User != admin || string(override.Values["accentColor"]) != `"sky"` ||
		override.Values["timeZone"] != nil {
		t.Fatal(result.Preferences)
	}

	result, err = ConvertPresentation(cat, map[string][]byte{"instancePreferences": []byte(`{"language":"ru--bad","density":"compact","accentColor":"#abcdef"}`)})
	if err != nil || len(result.Preferences) != 0 || !slices.Equal(result.Warnings, []string{"legacy_ui_accent", "legacy_ui_density", "legacy_ui_language"}) {
		t.Fatal(err, result)
	}
	result, err = ConvertPresentation(cat, map[string][]byte{"instancePreferences": []byte(`{
		"taskCalendar":{"startHour":9}, "calendar":{"allDayHeight":125,"objects":[{"objectKey":"Missing"}]},
		"notifications":{"categories":{"unknown":{"push":false}}}, "timeZone":"Example/Unknown",
		"kanbanColumnWidth":225, "taskDayStart":"25:00", "interfaceMode":"unknown"
	}`)})
	if err != nil || !slices.Equal(result.Warnings, []string{
		"legacy_ui_appearance", "legacy_ui_calendar_height", "legacy_ui_calendar_object", "legacy_ui_column_width",
		"legacy_ui_day_start", "legacy_ui_notification", "legacy_ui_task_calendar", "legacy_ui_time_zone",
	}) {
		t.Fatal(err, result.Warnings)
	}
}

func TestLegacyAccentPalette(t *testing.T) {
	seen := map[string]bool{}
	for _, column := range legacyAccentColumns {
		for _, color := range []string{column.base, column.pale, column.light, column.dark} {
			b := presentationBuilder{}
			d := newDisplay("")
			b.accent(d, color)
			if seen[color] || string(d.workspace["accentColor"]) != string(entityJSON(column.palette)) ||
				slices.Contains(b.Warnings, "legacy_ui_palette") != (color != column.base) {
				t.Fatal(color, d.workspace, b.Warnings)
			}
			seen[color] = true
		}
	}
	if len(seen) != 48 {
		t.Fatal(len(seen))
	}
}

func publishLegacyCaptions(t *testing.T, old *metadata.Catalog, files fstest.MapFS, changes map[string]json.RawMessage, sections map[string][]byte) *metadata.Catalog {
	t.Helper()
	if err := TranslateObjects(old, changes, sections); err != nil {
		t.Fatal(err)
	}
	accepted, err := old.ManagerOverrides(resources.Factory(), files, changes)
	if err != nil {
		t.Fatal(err)
	}
	for name, doc := range accepted {
		files["definition/objects/"+name+".json"] = &fstest.MapFile{Data: doc}
	}
	return entityCatalog(t, files)
}

func TestLegacyLocalizedCaptions(t *testing.T) {
	files := fstest.MapFS{}
	old := entityCatalog(t, files)
	sections := map[string][]byte{
		"entity:Contact": []byte(`{"key":"Contact","formatVersion":2,"titleField":"name","fields":{"name":{"type":"short_text"},"from":{"type":"datetime"},"to":{"type":"datetime"},"when":{"type":"datetime"},"note":{"type":"short_text"}}}`),
		"translations": []byte(`{
			"ru-RU":{"common":{"ui.scheduleStart":"Встреча"},"entities":{"Contact":{"singular":"Клиент","fields":{"name":"Полное имя","to":"До","note":"Заметка"}}}},
			"ru":{"entities":{"Contact":{"fields":{"name":"Имя клиента"}}}},
			"ru-BY":{"entities":{"Contact":{"fields":{"note":"Комментарий"}}}},
			"EN-us":{"entities":{"Contact":{"plural":"Customers"}}}
		}`),
	}
	changes, err := ConvertEntities(old, sections)
	if err != nil {
		t.Fatal(err)
	}
	// Whole restore compiles adapted definitions but reads captions from
	// the original v1 schedule, including arbitrary configured field keys.
	sections["entity:Contact"] = []byte(`{"key":"Contact","fields":{"name":{},"from":{},"to":{},"when":{},"note":{}},
		"ui":{"schedule":{"mapping":{"startField":"from","endField":"to"}},"taskDeadlineField":"when"}}`)
	candidate := publishLegacyCaptions(t, old, files, changes, sections)
	ru, en := candidate.Translations("Contact")["ru"], candidate.Translations("Contact")["en"]
	if ru.Label != "Клиент" || ru.PluralLabel != "Контакты" || ru.Fields["name"] != "Имя клиента" ||
		ru.Fields["from"] != "Встреча" || ru.Fields["to"] != "До" || ru.Fields["when"] != "Крайний срок" || ru.Fields["note"] != "" ||
		en.Label != "Contact" || en.PluralLabel != "Customers" || en.Fields["name"] != "Name" || en.Fields["from"] != "Start" || en.Fields["to"] != "End" {
		t.Fatal(ru, en)
	}
	result, err := ConvertPresentation(candidate, sections)
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_ui_language_conflict"}) {
		t.Fatal(err, result.Warnings)
	}
	changes = map[string]json.RawMessage{}
	if err = TranslateObjects(candidate, changes, sections); err != nil || len(changes) != 0 {
		t.Fatal(err, changes)
	}
	sections["translations"] = []byte(`{"fr":{"common":{"ui.other":"Test"}},"ru":{"common":{"ui.other":"Текст"},"entities":{"Contact":{"fields":{"deleted":"Старое"}},"Task":{"singular":"Работа"}}}}`)
	result, err = ConvertPresentation(candidate, sections)
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_ui_caption_kept", "legacy_ui_language", "legacy_ui_messages", "legacy_ui_translation"}) {
		t.Fatal(err, result.Warnings)
	}
}

func TestLegacyCalendarCaptions(t *testing.T) {
	files := fstest.MapFS{}
	old := entityCatalog(t, files)
	changes, err := ConvertEntities(old, map[string][]byte{
		"entity:Visit": []byte(`{"key":"Visit","formatVersion":2,"titleField":"name","fields":{"name":{"type":"short_text"},"hours":{"type":"duration"},"allDay":{"type":"boolean"},"scheduleStart":{"type":"datetime"}}}`),
		"entity:Tag":   []byte(`{"key":"Tag","formatVersion":2,"titleField":"name","fields":{"name":{"type":"short_text"},"color":{"type":"short_text"}}}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	sections := map[string][]byte{
		"entity:Visit": []byte(`{"key":"Visit","fields":{"hours":{},"allDay":{},"scheduleStart":{}},
			"ui":{"recordViews":{"calendar":{"enabled":true,"durationField":"hours","allDayField":"allDay"}}}}`),
		"entity:Tag": []byte(`{"key":"Tag","serviceManaged":true,"fields":{"name":{},"color":{}}}`),
	}
	// Shipped captions are independent of the optional overrides section.
	candidate := publishLegacyCaptions(t, old, files, changes, sections)
	visit := candidate.Translations("Visit")["ru"].Fields
	tag := candidate.Translations("Tag")["en"]
	if visit["hours"] != "Длительность" || visit["allDay"] != "Весь день" || visit["scheduleStart"] != "" ||
		tag.PluralLabel != "Tags" || tag.Fields["color"] != "Color" || tag.Fields["owner"] != "" {
		t.Fatal(visit, tag)
	}
	// A v1 field caption could have up to 2000 characters. An oversized
	// caption must neither truncate nor prevent other captions from migrating.
	sections["translations"] = []byte(`{"ru":{"entities":{"Visit":{"singular":"Встреча","fields":{"allDay":"` + strings.Repeat("я", 513) + `","hours":"` + strings.Repeat("я", 512) + `"}}}}}`)
	b := presentationBuilder{}
	locales, err := legacyTranslations(sections, b.warn)
	ru := locales["ru"].Entities["Visit"]
	if err != nil || !slices.Equal(b.Warnings, []string{"legacy_ui_caption_length"}) || ru.Singular != "Встреча" ||
		ru.Fields["hours"] != strings.Repeat("я", 512) || ru.Fields["allDay"] != "Весь день" {
		t.Fatal(err, b.Warnings)
	}
}
