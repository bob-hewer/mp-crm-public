package transfer

import (
	"encoding/json"
	"maps"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
)

func TestLegacyPresentation(t *testing.T) {
	files := fstest.MapFS{}
	old := entityCatalog(t, files)
	contact, err := os.ReadFile("testdata/legacy-entities/ExampleContact.json")
	if err != nil {
		t.Fatal(err)
	}
	user := records.NewID()
	sections := map[string][]byte{
		"entity:ExampleContact":        contact,
		"translations":                 []byte(`{"ru":{"entities":{"ExampleContact":{"singular":"Контакт","plural":"Контакты","fields":{"name":"Имя"}}}}}`),
		"navigation":                   []byte(`[{"id":"work","kind":"folder","label":"Work"},{"id":"contact","kind":"object","objectKey":"ExampleContact","parentId":"work"}]`),
		"layout:ExampleContact:create": []byte(`{"formatVersion":2,"kind":"create","entity":"ExampleContact","blocks":[{"rows":[{"columns":[{"fields":["name"]},{"fields":["email"]}]}]}]}`),
		"layout:ExampleContact:detail": []byte(`{"formatVersion":5,"kind":"detail","entity":"ExampleContact","tabs":[{"id":"overview","title":"Owner","widgets":[{"kind":"field","id":"a","field":"email","labelPosition":"top"},{"kind":"field","id":"b","field":"name"}],"rows":[{"widgetIds":["b","a"]}]}],"cardTabs":[{"id":"main","title":"General","sectionIds":["overview"],"services":["files","tasks"]}],"startCardTab":"main","fullLayout":{"tabs":[{"id":"overview","widgets":[{"kind":"field","field":"active"}]}],"cardTabs":[{"id":"full","title":"Full","sectionIds":["overview"]}]}}`),
		"layout:ExampleContact:list":   []byte(`{"formatVersion":3,"kind":"list","entity":"ExampleContact","blocks":[{"rows":[{"columns":[{"fields":["email"],"width":250},{"fields":["name"]}]}]}]}`),
		"layout:ExampleContact:kanban": []byte(`{"formatVersion":3,"kind":"kanban","entity":"ExampleContact","fields":["email"]}`),
		"settings":                     []byte(`{"mp_kanban_board/1":{"object_id":"ExampleContact","status_field_id":"ExampleContact.active"}}`),
		"instancePreferences":          []byte(`{"theme":"dark","sidebarFolders":{"work":false}}`),
		"preferences":                  []byte(`{"mp_user_preference/1":{"user_id":"` + user + `","values_json":"{\"scopes\":{\"tables\":{\"records\":{\"ExampleContact\":{\"view\":\"kanban\",\"sort\":{\"field\":\"name\",\"direction\":\"desc\"}}}}}}"},"mp_record_favorite/1":{"recipient":"` + user + `","object_id":"ExampleContact","record_id":"` + records.NewID() + `"}}`),
	}
	changes, err := ConvertEntities(old, sections)
	if err != nil {
		t.Fatal(err)
	}
	candidate := publishLegacyCaptions(t, old, files, changes, sections)
	if candidate.Translations("ExampleContact")["ru"].Fields["name"] != "Имя" {
		t.Fatal(candidate.Translations("ExampleContact"))
	}
	changes.Objects = map[string]json.RawMessage{}
	if err := TranslateObjects(candidate, changes.Objects, sections); err != nil || len(changes.Objects) != 0 {
		t.Fatal("translation changed on retry", err, changes)
	}
	result, err := ConvertPresentation(candidate, sections)
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_board_group"}) || len(result.Layouts) != 3 || len(result.Favorites) != 1 || len(result.Preferences) != 3 {
		t.Fatal(err, result.Warnings, len(result.Layouts), len(result.Favorites), len(result.Preferences))
	}
	if !slices.Equal(result.Layouts[0].Layout.Fields, []string{"email"}) || !slices.Equal(result.Layouts[1].Layout.Fields, []string{"email"}) || !slices.Equal(result.Layouts[2].Layout.Fields, []string{"active"}) {
		t.Fatal(result.Layouts)
	}
	var tabs []cardTab
	if json.Unmarshal(result.Layouts[1].Layout.Content, &tabs) != nil || len(tabs) != 1 || !tabs[0].Start || len(tabs[0].Groups) != 3 || tabs[0].Groups[0].Settings["email"].Style != "tile" {
		t.Fatal(tabs)
	}
	global := result.Preferences[1].Values
	if !strings.Contains(string(global["navigation"]), menuID("work")) || !strings.Contains(string(global["sidebarFolders"]), menuID("work")) || !strings.Contains(string(global["recordViews.ExampleContact"]), `"width":250`) || !strings.Contains(string(global["recordViews.ExampleContact"]), `"field":"name"`) || strings.Contains(string(global["recordViews.ExampleContact"]), `"groupBy"`) {
		t.Fatal(global)
	}
	if !strings.Contains(string(result.Preferences[2].Values["recordViews.ExampleContact"]), `"mode":"board"`) {
		t.Fatal(result.Preferences)
	}
	for key, data := range map[string]string{
		"layout:ExampleContact:detail": `{"formatVersion":5,"kind":"detail","entity":"ExampleContact","tabs":[{"id":"bad"}],"cardTabs":[{"sectionIds":["missing"]}]}`,
		"navigation":                   `[{"kind":"object","objectKey":"ExampleContact","parentId":"missing","id":"x"}]`,
		"preferences":                  `{"mp_user_preference/1":{"user_id":"bad","values_json":"{}"}}`,
	} {
		if _, err := ConvertPresentation(candidate, map[string][]byte{key: []byte(data)}); err == nil {
			t.Fatal("bad section accepted", key)
		}
	}
}

func TestLegacyPresentationCardWidths(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	user := records.NewID()
	result, err := ConvertPresentation(cat, map[string][]byte{
		"instancePreferences": []byte(`{"cardWidths":{"standard":720,"full":1280},"records":{"Task":{"paneWidth":240,"columns":["name"],"widths":{"name":315}}}}`),
		"preferences": entityJSON(map[string]any{"mp_user_preference/1": map[string]string{
			"user_id": user, "values_json": `{"scopes":{"global":{"cardWidths":{"standard":940}},"objectViews":{"records":{"Task":{"paneWidth":1600,"view":"table"}}}}}`,
		}}),
	})
	if err != nil || len(result.WarningDetails) != 0 || len(result.Preferences) != 2 {
		t.Fatal(err, result.WarningDetails, result.Preferences)
	}
	shared, personal := result.Preferences[0], result.Preferences[1]
	if shared.User != "" || string(shared.Values["cardWidth"]) != "720" ||
		!strings.Contains(string(shared.Values["recordViews.Task"]), `"width":315`) ||
		personal.User != user || string(personal.Values["cardWidth"]) != "940" ||
		!strings.Contains(string(personal.Values["recordViews.Task"]), `"mode":"table"`) {
		t.Fatal(shared, personal)
	}
}

func TestLegacyPresentationOrderCalendar(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Order.json": {Data: []byte(`{"fields":{
		"scheduleStart":{"type":"datetime"},"scheduleEnd":{"type":"datetime"},"scheduleAllDay":{"type":"boolean"},
		"scheduleDuration":{"type":"duration"},"privateDuration":{"type":"integer","settings":{"query":{"filter":false}}}
	}}`)}})
	sections := map[string][]byte{"entity:Order": []byte(`{"key":"Order","ui":{"recordViews":{"calendar":{"enabled":true,
		"startField":"scheduleStart","endField":"scheduleEnd","allDayField":"scheduleAllDay","durationField":"scheduleDuration"}}}}`)}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Warnings) != 0 || len(result.Preferences) != 1 {
		t.Fatal(err, result)
	}
	view := string(result.Preferences[0].Values["recordViews.Order"])
	if !strings.Contains(view, `"durationField":"scheduleDuration"`) || !strings.Contains(view, `"allDayField":"scheduleAllDay"`) {
		t.Fatal(view)
	}
	sections["entity:Order"] = []byte(`{"key":"Order","ui":{"recordViews":{"calendar":{"enabled":true,
		"startField":"scheduleStart","allDayField":"scheduleEnd","durationField":"privateDuration"}}}}`)
	result, err = ConvertPresentation(cat, sections)
	if err != nil || len(result.WarningDetails) != 1 || result.WarningDetails[0].Code != "legacy_calendar_mapping" ||
		result.WarningDetails[0].Count != 2 || strings.Contains(string(result.Preferences[0].Values["recordViews.Order"]), "privateDuration") {
		t.Fatal(err, result)
	}
}

func TestLegacyPresentationTaskCalendar(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	result, err := ConvertPresentation(cat, map[string][]byte{
		"entity:Task": []byte(`{"key":"Task","ui":{"recordViews":{"calendar":{"enabled":true,
			"startField":"startAt","endField":"scheduledEndAt","durationField":"duration",
			"allDayField":"allDay","colorField":"priority","defaultView":"week"}}}}`),
	})
	if err != nil || len(result.Preferences) != 1 {
		t.Fatal(err, result)
	}
	views := string(result.Preferences[0].Values["recordViews.Task"])
	for _, mapping := range []string{`"startField":"start"`, `"endField":"end"`, `"colorField":"priority"`,
		`"allDayField":"allDay"`, `"durationField":"duration"`} {
		if !strings.Contains(views, mapping) {
			t.Fatal(views, result.WarningDetails)
		}
	}
	if len(result.Warnings) != 0 {
		t.Fatal(result.WarningDetails)
	}
	field, _, ok := cat.RecordField("Task", "priority")
	var options []struct{ Key, Color, Icon string }
	if !ok || field.Type != "enum" || json.Unmarshal(field.Settings["options"], &options) != nil ||
		!slices.Equal(options, []struct{ Key, Color, Icon string }{
			{"normal", "neutral", "flag-filled"}, {"medium", "amber", "flag-filled"}, {"high", "red", "flag-filled"},
			{"low", "#64748b", "flag-filled"}, {"urgent", "#dc2626", "flag-filled"},
		}) {
		t.Fatal(field)
	}
	plan := RestorePlan{}
	ref := records.Ref{Object: "Task", ID: records.NewID()}
	decoder := records.NewCommandDecoder(cat)
	for _, key := range []string{"low", "urgent"} {
		values, err := plan.restoreValues(cat, ref, map[string]any{"priority": key, "allDay": true})
		if err != nil || len(plan.Warnings) != 0 || values["priority"] != key || values["allDay"] != true {
			t.Fatal(err, values, plan.Warnings)
		}
		if restored, err := decoder.DecodeRestoreValues(ref, values); err != nil || restored.Columns["priority"] != key {
			t.Fatal("legacy priority lost", err)
		}
		if _, err := decoder.DecodeDraftValues(access.Principal{}, ref, values, true); err == nil {
			t.Fatal("new priority accepted retired key", key)
		}
	}
	if _, err := decoder.DecodeRestoreValues(ref, map[string]any{"priority": "unknown"}); err == nil {
		t.Fatal("unknown priority restored")
	}
}

func TestLegacyPresentationCardTitle(t *testing.T) {
	files := fstest.MapFS{}
	cat := publishEntities(t, entityCatalog(t, files), files, map[string][]byte{
		"entity:Sample": []byte(`{"key":"Sample","formatVersion":2,"titleField":"caption","fields":{
			"caption":{"type":"short_text"},"name":{"type":"short_text","required":true}}}`),
	})
	sections := map[string][]byte{
		"layout:Sample:create": []byte(`{"entity":"Sample","kind":"create","formatVersion":3,
			"fields":["caption","name","caption"],"sidebar":["caption"]}`),
		"layout:User:detail": []byte(`{"entity":"User","kind":"detail","formatVersion":5,
			"main":{"kind":"group","labelWidth":5,"children":[{"kind":"field","field":"displayName"}]},
			"tabs":[{"id":"summary","widgets":[{"kind":"field","field":"displayName"},{"kind":"field","field":"name"}]}],
			"cardTabs":[{"id":"start","sectionIds":["summary"]}]}`),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Layouts) != 3 || len(result.Warnings) != 0 {
		t.Fatal(err, result.Warnings, len(result.Layouts))
	}
	for _, entry := range result.Layouts {
		// Title-only cards retain an explicit empty body so the renderer does
		// not substitute its default layout with every field.
		want := []string{}
		if entry.Object == "Sample" {
			want = []string{"name"}
		}
		var tabs []cardTab
		if entry.Layout.Fields == nil || !slices.Equal(entry.Layout.Fields, want) ||
			json.Unmarshal(entry.Layout.Content, &tabs) != nil || len(tabs) != 1 || len(tabs[0].Groups) != 1 ||
			!slices.Equal(slices.Concat(tabs[0].Groups[0].Rows...), want) || len(tabs[0].Groups[0].Settings) != 0 {
			t.Fatal(entry.Object, entry.Kind, entry.Layout.Fields, tabs)
		}
		group := tabs[0].Groups[0]
		if len(want) == 0 && (group.Rows == nil || group.Style != "linear" || group.LabelWidth != 160 || group.Width != "full" || group.Widget != "fields") {
			t.Fatal("invalid title-only body", group)
		}
	}
}

func TestLegacyPresentationCardDependencyLimit(t *testing.T) {
	// No explicit titleField. Compilation installs name, and its placement
	// must not displace any of the 1,000 allowed body dependencies.
	fields := map[string]any{}
	names := []string{"name"}
	for i := range 1001 {
		key := "field" + strconv.Itoa(i)
		fields[key] = map[string]string{"type": "short_text"}
		names = append(names, key)
	}
	cat := entityCatalog(t, fstest.MapFS{
		"definition/objects/Batch.json": {Data: entityJSON(map[string]any{"fields": fields})},
	})
	convert := func(names []string) (Presentation, error) {
		doc := entityJSON(map[string]any{"entity": "Batch", "formatVersion": 2, "kind": "create", "fields": names})
		return ConvertPresentation(cat, map[string][]byte{"layout:Batch:create": doc})
	}
	result, err := convert(names[:1001])
	if err != nil || len(result.Warnings) != 0 || len(result.Layouts) != 1 || !slices.Equal(result.Layouts[0].Layout.Fields, names[1:1001]) {
		t.Fatal(err, result.Warnings, len(result.Layouts))
	}
	_, err = convert(names)
	if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != "legacy_layout" {
		t.Fatal("expected dependency limit error", err)
	}
}

func TestLegacyPresentationPlacementWarnings(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	for _, test := range []struct {
		kind, data, warning, field, setting string
	}{
		{"create", `"fields":["name","missing"]`, "legacy_placement_field", "missing", "fields"},
		{"create", `"fields":[]`, "legacy_placement_empty", "", "fields"},
		{"list", `"blocks":[{"rows":[{"columns":[{"fields":["name","name"]}]}]}]`, "legacy_placement_duplicate", "name", "columns"},
		{"kanban", `"fields":["name","unknown"]`, "legacy_placement_field", "unknown", "fields"},
	} {
		doc := []byte(`{"entity":"Task","kind":"` + test.kind + `","formatVersion":2,` + test.data + `}`)
		result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:" + test.kind: doc})
		if err != nil || !slices.Equal(result.Warnings, []string{test.warning}) {
			t.Fatal(test.data, err, result.Warnings)
		}
		requireLayoutWarning(t, result, test.warning, WarningLocation{Object: "Task", Field: test.field, Section: test.kind, Setting: test.setting})
	}
	detail := []byte(`{"entity":"Task","kind":"detail","formatVersion":4,
		"tabs":[{"id":"first","widgets":[{"kind":"field","field":"dueAt","widthUnits":9,"labelWidth":20}]}]}`)
	result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": detail})
	if err != nil || len(result.Layouts) != 2 || !slices.Equal(result.Warnings, []string{"legacy_placement_size"}) {
		t.Fatal(err, result.Warnings)
	}
	placement := relationGroups(t, result.Layouts[0], 2)[0].Settings["deadline"]
	if placement.LabelWidth != 64 || placement.Units != 0 {
		t.Fatal(placement)
	}
}

func TestLegacyPresentationRepeatedPlacements(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	detail := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
		"main":{"kind":"group","children":[{"kind":"field","field":"name"},{"kind":"field","field":"status"}]},
		"tabs":[
			{"id":"summary","widgets":[
				{"kind":"field","field":"name","widthUnits":99},
				{"kind":"field","field":"status","title":"Summary","labelPosition":"top"},
				{"kind":"field","field":"name","labelWidth":5},
				{"kind":"field","field":"dueAt","widthUnits":3}]},
			{"id":"other","widgets":[{"kind":"group","children":[
				{"kind":"field","field":"dueAt","widthUnits":2},
				{"kind":"field","field":"status","title":"Other","labelPosition":"left","labelWidth":112}]}]},
			{"id":"notes","widgets":[{"kind":"field","field":"status","title":"Notes"}]}
		],
		"cardTabs":[{"id":"first","sectionIds":["summary","other"]},{"id":"second","sectionIds":["notes"]}]}`)
	result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": detail})
	if err != nil || len(result.Layouts) != 2 || len(result.Warnings) != 0 {
		t.Fatal(err, result.Warnings, len(result.Layouts))
	}
	for _, layout := range result.Layouts {
		if !slices.Equal(layout.Layout.Fields, []string{"status", "deadline"}) {
			t.Fatal("layout dependencies", layout.Layout.Fields)
		}
		var tabs []cardTab
		if err := json.Unmarshal(layout.Layout.Content, &tabs); err != nil || len(tabs) != 2 || len(tabs[0].Groups) != 3 || len(tabs[1].Groups) != 1 {
			t.Fatal(err, tabs)
		}
		main, summary, other, notes := tabs[0].Groups[0], tabs[0].Groups[1], tabs[0].Groups[2], tabs[1].Groups[0]
		if main.Section != 0 || !slices.Equal(slices.Concat(main.Rows...), []string{"status"}) || len(main.Settings) != 0 ||
			summary.Section != 1 || !slices.Equal(slices.Concat(summary.Rows...), []string{"status", "deadline"}) ||
			summary.Settings["status"].Title != "Summary" || summary.Settings["status"].Style != "tile" || summary.Settings["deadline"].Units != 3 ||
			other.Section != 2 || !slices.Equal(slices.Concat(other.Rows...), []string{"deadline", "status"}) ||
			other.Settings["status"].Title != "Other" || other.Settings["status"].Style != "linear" || other.Settings["status"].LabelWidth != 112 || other.Settings["deadline"].Units != 2 ||
			notes.Section != 0 || !slices.Equal(slices.Concat(notes.Rows...), []string{"status"}) || notes.Settings["status"].Title != "Notes" {
			t.Fatal(tabs)
		}
	}
}

func TestLegacyPresentationSectionDuplicates(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	detail := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
		"tabs":[{"id":"first","widgets":[
			{"kind":"field","id":"a","field":"dueAt","title":"First"},
			{"kind":"group","id":"b","children":[{"kind":"field","field":"deadline","title":"Duplicate"}]}
		],"rows":[{"widgetIds":["a"]},{"widgetIds":["b"]}]}],
		"cardTabs":[{"id":"page","sectionIds":["first"]}]}`)
	result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": detail})
	if err != nil || len(result.Layouts) != 2 || !slices.Equal(result.Warnings, []string{"legacy_placement_duplicate"}) {
		t.Fatal(err, result.Warnings)
	}
	requireLayoutWarning(t, result, "legacy_placement_duplicate", WarningLocation{Object: "Task", Field: "deadline", Section: "detail", Setting: "fields"})
	for _, layout := range result.Layouts {
		var tabs []cardTab
		if err := json.Unmarshal(layout.Layout.Content, &tabs); err != nil || len(tabs) != 1 || len(tabs[0].Groups) != 1 ||
			!slices.Equal(slices.Concat(tabs[0].Groups[0].Rows...), []string{"deadline"}) || tabs[0].Groups[0].Settings["deadline"].Title != "First" {
			t.Fatal(err, tabs)
		}
	}
}

func TestLegacyPresentationAdditionalSection(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	detail := []byte(`{"entity":"Task","kind":"detail","formatVersion":4,
		"main":{"kind":"group","children":[{"kind":"field","field":"status"}]},
		"leftWidgets":[{"kind":"field","field":"name"},{"kind":"field","field":"status","title":"Details"}],
		"tabs":[{"id":"other","widgets":[{"kind":"field","field":"dueAt"}]}]}`)
	result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": detail})
	if err != nil || len(result.Layouts) != 2 || len(result.Warnings) != 0 {
		t.Fatal(err, result.Warnings)
	}
	var tabs []cardTab
	if err := json.Unmarshal(result.Layouts[0].Layout.Content, &tabs); err != nil || len(tabs) != 1 || len(tabs[0].Sections) != 4 ||
		len(tabs[0].Groups) != 4 || tabs[0].Groups[3].Widget != "resources" || tabs[0].Groups[3].Section != 3 ||
		tabs[0].Groups[1].Section != 1 || tabs[0].Groups[1].Settings["status"].Title != "Details" || !slices.Equal(slices.Concat(tabs[0].Groups[1].Rows...), []string{"status"}) {
		t.Fatal(err, tabs)
	}
}

func TestLegacyTaskSettings(t *testing.T) {
	board, stage, list, task := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	taskRow := taskCatalogueRow(task, "Run")
	val := property(taskRow, "values")
	val["boardId"], val["stageId"], val["typeId"] = board, stage, "custom"
	if err := taskLink(taskRow, "lists", list); err != nil {
		t.Fatal(err)
	}
	plan := RestorePlan{Sections: map[string][]byte{
		"settings":         []byte(`{"mp_task_type_catalog/[1]":{"types":[{"id":"custom","name":"Release","isMilestone":true}]},"mp_task_board/1":{"id":"` + board + `","list_id":"` + list + `","definition":{"id":"` + board + `","name":"Board","wipLimit":3,"allowedTypeIds":["custom"],"stages":[{"id":"` + stage + `","role":"success"}]}}}`),
		"records:Task":     entityJSON(map[string]any{task: taskRow}),
		"records:TaskList": entityJSON(map[string]any{list: taskCatalogueRow(list, "List")}),
	}}
	if err := PrepareTaskSettings(&plan); err != nil {
		t.Fatal(err)
	}
	rows, err := plan.RecordRows(entityCatalog(t, fstest.MapFS{}))
	if err != nil || len(rows) != 4 {
		t.Fatal(err, len(rows))
	}
	for key, id := range map[string]string{"Task": task, "TaskBoard": board, "TaskList": list, "TaskType": taskTypeID("custom")} {
		rows, err := sectionRows(plan.Sections, "records:"+key)
		if err != nil || rows[id] == nil {
			t.Fatal(err, rows)
		}
		values := property(rows[id], "values")
		if key == "TaskBoard" {
			if values["wipLimit"] != json.Number("3") {
				t.Fatal(values)
			}
			continue
		}
		if key == "Task" && (values["status"] != "completed" || values["milestone"] != true || !strings.Contains(string(entityJSON(rows)), taskTypeID("custom"))) {
			t.Fatal(rows)
		}
		if !strings.Contains(string(entityJSON(property(rows[id], "relations"))), board) {
			t.Fatal(key, rows)
		}
	}
}

func TestLegacyPresentationEntityDefaults(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"},"starts":{"type":"date"},"stage":{"type":"enum","settings":{"options":["one","two"]}}}}`)}})
	sections := map[string][]byte{
		"entity:Batch":       []byte(`{"key":"Batch","ui":{"navigation":{"folder":"Work","order":5},"recordViews":{"kanban":{"enabled":true,"statusField":"stage","columnOptions":["two"],"colorColumns":true},"calendar":{"enabled":true,"startField":"starts","defaultView":"list"}}}}`),
		"navigation":         []byte("null"),
		"layout:Task:detail": []byte(`{"entity":"Task","kind":"detail","formatVersion":5,"taskFieldScopes":{"dueAt":"all"},"taskListTemplates":{},"left":["name"],"tabs":[{"id":"first","titleKey":"details","widgets":[{"kind":"field","field":"dueAt"}]}],"cardTabs":[{"id":"page","titleKey":"main","sectionIds":["first"],"services":["tasks","subtasks","dependencies","files","history","bookingAccess","resourceLoad"]}]}`),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Warnings) > 0 || len(result.Preferences) != 1 || len(result.Layouts) != 2 {
		t.Fatal(err, result.Warnings, len(result.Preferences), len(result.Layouts))
	}
	shared := result.Preferences[0].Values
	if !strings.Contains(string(shared["navigation"]), `"label":"Work"`) {
		t.Fatal(shared)
	}
	for _, value := range []string{`"groupBy":"stage"`, `"hidden":["one"]`, `"period":"schedule"`, `"startField":"starts"`, `"titleField":"name"`} {
		if !strings.Contains(string(shared["recordViews.Batch"]), value) {
			t.Fatal(value, string(shared["recordViews.Batch"]))
		}
	}
	for _, layout := range result.Layouts {
		if !slices.Equal(layout.Layout.Fields, []string{"deadline", "predecessors", "successors"}) || !strings.Contains(string(layout.Layout.Content), `"titleKey":"details"`) || strings.Count(string(layout.Layout.Content), `"widget":"tasks"`) != 1 {
			t.Fatal(layout.Layout.Fields, string(layout.Layout.Content))
		}
	}
}

func TestLegacyPresentationRecordOpening(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	sections := map[string][]byte{"entity:Task": []byte(`{"key":"Task","ui":{"recordOpening":{
		"table":{"view":"full_drawer","create":"standard_modal"},
		"kanban":{"view":"standard_modal"},
		"calendar":{"view":"standard_drawer"},
		"taskList":{"create":"full_drawer"},
		"search":{"view":"standard_modal"},
		"notification":{"view":"standard_drawer"},
		"relation":{"view":"standard_drawer"},
		"direct":{"view":"full_drawer"}
	}}}`)}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Warnings) != 0 || len(result.Preferences) != 1 {
		t.Fatal(err, result.Warnings)
	}
	var policy map[string]map[string]string
	if err := json.Unmarshal(result.Preferences[0].Values["recordOpening.Task"], &policy); err != nil ||
		policy["table"]["view"] != "expanded" || policy["table"]["create"] != "dialog" ||
		policy["board"]["create"] != "dialog" || policy["board"]["view"] != "dialog" ||
		policy["calendar"]["view"] != "panel" || policy["taskList"]["create"] != "expanded" ||
		policy["direct"]["view"] != "expanded" || policy["search"]["view"] != "dialog" ||
		policy["relation"]["view"] != "panel" || policy["notification"]["view"] != "panel" {
		t.Fatal(err, policy)
	}
	sections["entity:Task"] = []byte(`{"key":"Task","ui":{"recordOpening":{
		"table":{"view":"standard_modal","create":"full_modal"},
		"relatedView":{"view":"standard_modal"},"search":{"create":"standard_drawer"}
	}}}`)
	result, err = ConvertPresentation(cat, sections)
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_record_opening"}) ||
		len(result.Preferences) != 1 || string(result.Preferences[0].Values["recordOpening.Task"]) != `{"table":{"view":"dialog"}}` {
		t.Fatal(err, result)
	}
}

func TestLegacyPresentationRelationDisplays(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	detail := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
		"taskFieldScopes":{"dueAt":"all"},"left":["name","dueAt"],"tabs":[{"id":"first","widgets":[
			{"kind":"relation","id":"a","field":"successors","view":{"views":["table"],"allowAdd":false},"miniTable":{"display":"tags"}},
			{"kind":"relation","id":"b","field":"predecessors","view":{"views":["table"],"allowAdd":false},"miniTable":{"display":"list"}}]}],
		"cardTabs":[{"id":"page","sectionIds":["first"],"services":["dependencies","bookingAccess","resourceLoad"]}]}`)
	result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": detail})
	if err != nil || len(result.Layouts) != 2 || len(result.Warnings) != 0 {
		t.Fatal(err, result.Warnings)
	}
	for _, layout := range result.Layouts {
		groups := relationGroups(t, layout, 4)
		tags, rows := groups[1].Settings["successors"], groups[2].Settings["predecessors"]
		if tags.RelationView != "tags" || tags.AllowAdd == nil || *tags.AllowAdd ||
			rows.RelationView != "rows" || rows.AllowAdd == nil || *rows.AllowAdd {
			t.Fatal(groups)
		}
		if groups[3].Section != 2 || !slices.Equal(slices.Concat(groups[3].Rows...), []string{"predecessors", "successors"}) {
			t.Fatal("dependency service missing from its own section", groups)
		}
	}
}

func TestLegacyPresentationRelationTables(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{
		"definition/objects/Batch.json": {Data: []byte(`{"fields":{"links":{"type":"parent_many"}},"relations":{"links":{"targets":["User","Batch"]}}}`)},
	})
	sections := map[string][]byte{
		"layout:Batch:detail": []byte(`{"entity":"Batch","kind":"detail","formatVersion":5,
			"tabs":[
				{"id":"summary","widgets":[{"kind":"relation","field":"links","title":"Summary",
					"view":{"views":["table"],"allowAdd":false,"columns":["name"],"widths":{"name":160}},
					"miniTable":{"display":"table","presets":{"User":"short"}}}]},
				{"id":"other","widgets":[{"kind":"relation","field":"links","view":{"views":["table"],"allowAdd":true}}]}
			],"cardTabs":[{"id":"page","sectionIds":["summary","other"]}]}`),
		"layout:User:detail": []byte(`{"entity":"User","kind":"detail","formatVersion":5,
			"tabs":[{"id":"first","widgets":[{"kind":"field","field":"displayName"}]}],
			"cardTabs":[{"id":"page","sectionIds":["first"]}],
			"miniTableDefaults":{"standard":{"columns":["displayName"],"widths":{"username":180}},"full":{"columns":["displayName","username"],"widths":{"username":240}}},
			"miniTablePresets":{"short":{"name":"Short","columns":["username","displayName"],"widths":{"username":120}}}}`),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Layouts) != 4 || len(result.Warnings) != 0 {
		t.Fatal(err, result.Warnings, len(result.Layouts))
	}
	for i, variant := range []string{"compact", "detail"} {
		layout := result.Layouts[i]
		if layout.Object != "Batch" || layout.Kind != variant {
			t.Fatal("expected Batch layout", variant)
		}
		groups := relationGroups(t, layout, 2)
		if !slices.Equal(layout.Layout.Fields, []string{"links"}) || groups[0].Widget != "relations" || groups[1].Widget != "relations" {
			t.Fatal(layout.Layout.Fields, groups)
		}
		summary, other := groups[0].Settings["links"], groups[1].Settings["links"]
		if summary.RelationView != "table" || summary.AllowAdd == nil || *summary.AllowAdd ||
			other.RelationView != "table" || other.AllowAdd != nil {
			t.Fatal(summary, other)
		}
		if len(summary.Tables) != 2 || !slices.Equal(summary.Tables["User"].Columns, []string{"login", "name"}) ||
			!maps.Equal(summary.Tables["User"].Widths, map[string]int{"login": 120}) ||
			!slices.Equal(summary.Tables["User"].ExpandedColumns, []string{"name"}) ||
			!maps.Equal(summary.Tables["User"].ExpandedWidths, map[string]int{"name": 160}) ||
			summary.Tables["Batch"].ExpandedColumns != nil || summary.Tables["Batch"].ExpandedWidths != nil ||
			!slices.Equal(summary.Tables["Batch"].Columns, []string{"name"}) || summary.Tables["Batch"].Widths["name"] != 160 {
			t.Fatal("preset or fallback changed", summary.Tables)
		}
		want, width := []string{"name"}, 180
		if variant == "detail" {
			want, width = []string{"name", "login"}, 240
		}
		if len(other.Tables) != 1 || !slices.Equal(other.Tables["User"].Columns, want) || other.Tables["User"].Widths["login"] != width {
			t.Fatal("incorrect target defaults", layout.Kind, other.Tables)
		}
	}
}

func TestLegacyPresentationRelationTableQuery(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	detail := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
		"tabs":[{"id":"first","widgets":[
			{"kind":"relation","field":"predecessors","view":{"views":["table"],
			 "columns":["name","assignee.username"],"sort":{"field":"dueAt","direction":"desc"},
			 "filters":[{"field":"dueAt","op":"is_not_null"},{"logic":"or","filters":[
				  {"field":"name","op":"starts_with","value":"A"},{"field":"name","op":"not_contains","value":"B"}]}]}}
		]}],"cardTabs":[{"id":"page","sectionIds":["first"]}],
		"miniTableDefaults":{"standard":{"columns":["assignee.displayName","dueAt"],"widths":{"assignee.displayName":170,"assignee.username":130}}}}`)
	result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": detail})
	if err != nil || len(result.Layouts) != 2 || len(result.Warnings) != 0 {
		t.Fatal(err, result.Warnings)
	}
	for _, layout := range result.Layouts {
		settings := relationGroups(t, layout, 1)[0].Settings["predecessors"]
		table := settings.Tables["Task"]
		want := `{"args":[{"args":[{"field":"deadline","op":"isNull"}],"op":"not"},{"args":[{"field":"name","op":"startsWith","value":"A"},{"args":[{"args":[{"field":"name","op":"isNull"}],"op":"not"},{"args":[{"field":"name","op":"contains","value":"B"}],"op":"not"}],"op":"and"}],"op":"or"}],"op":"and"}`
		if settings.RelationView != "table" || string(table.Filter) != want || !slices.Equal(table.Sort, []records.QuerySort{{Field: "deadline", Desc: true}}) {
			t.Fatal("filter or order", settings.RelationView, string(table.Filter), table.Sort)
		}
		if layout.Kind == "compact" {
			if !slices.Equal(table.Columns, []string{"assignee.name", "deadline"}) || !maps.Equal(table.Widths, map[string]int{"assignee.name": 170, "assignee.login": 130}) ||
				!slices.Equal(table.ExpandedColumns, []string{"name", "assignee.login"}) || table.ExpandedWidths == nil || len(table.ExpandedWidths) != 0 {
				t.Fatal("mini and expanded", table)
			}
		} else if !slices.Equal(table.Columns, []string{"name", "assignee.login"}) || table.ExpandedColumns != nil || table.ExpandedWidths != nil {
			t.Fatal("no mini-table preset", table)
		}
	}
}

func TestLegacyPresentationRelationTableAutomaticColumns(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	for _, columns := range []string{"", `"columns":[],`} {
		detail := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
			"tabs":[{"id":"first","widgets":[{"kind":"relation","field":"predecessors","view":{` + columns + `
			 "filters":[{"field":"name","op":"is_null"}],"sort":{"field":"name","direction":"asc"}}}]}],
			"cardTabs":[{"id":"page","sectionIds":["first"]}]}`)
		result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": detail})
		if err != nil || len(result.Layouts) != 2 || len(result.Warnings) != 0 {
			t.Fatal(err, result.Warnings)
		}
		table := relationGroups(t, result.Layouts[0], 1)[0].Settings["predecessors"].Tables["Task"]
		if (table.Columns == nil) != (columns == "") || len(table.Columns) != 0 || !slices.Equal(table.Sort, []records.QuerySort{{Field: "name"}}) ||
			string(table.Filter) != `{"field":"name","op":"isNull"}` {
			t.Fatal(columns, table, string(table.Filter))
		}
	}
}

func TestLegacyPresentationRelationTableTargetContract(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{
		"definition/objects/Batch.json": {Data: []byte(`{"fields":{
			"lines":{"type":"relation_many"},"parent":{"type":"relation"},"blocked":{"type":"relation","settings":{"api":{"read":false}}},
			"mixed":{"type":"parent"},"internal":{"type":"short_text","settings":{"hidden":true}},
			"local":{"type":"short_text","settings":{"api":{"read":false}}},
			"excluded":{"type":"short_text","settings":{"presentation":{"list":false,"detail":false}}},
			"privateNote":{"type":"short_text","settings":{"presentation":{"list":false,"detail":true}}},
			"amount":{"type":"currency","settings":{"currency":"RUB"}}
		},"relations":{"lines":{"targets":["Batch"]},"parent":{"targets":["Batch"]},"mixed":{"targets":["Batch","User"]},"blocked":{"targets":["Batch"]}}}`)},
	})
	detail := []byte(`{"entity":"Batch","kind":"detail","formatVersion":5,
		"tabs":[{"id":"first","widgets":[{"kind":"relation","field":"lines","view":{
		"columns":["name","parent.name","mixed.name","parent.internal","blocked.name","parent.local","parent.excluded","parent.privateNote"],
		"widths":{"parent.name":121,"parent.internal":400,"mixed.name":120,"parent.privateNote":200},
		"sort":{"field":"amount","direction":"desc"},"filters":[{"field":"amount","op":"gt","value":"20.25"}]}}]}],
		"cardTabs":[{"id":"page","sectionIds":["first"]}]}`)
	result, err := ConvertPresentation(cat, map[string][]byte{"layout:Batch:detail": detail})
	if err != nil || len(result.Layouts) != 2 || !slices.Equal(result.Warnings, []string{"legacy_placement_field"}) {
		t.Fatal(err, result.Warnings)
	}
	table := relationGroups(t, result.Layouts[0], 1)[0].Settings["lines"].Tables["Batch"]
	if !slices.Equal(table.Columns, []string{"name", "parent.name", "parent.privateNote"}) || !maps.Equal(table.Widths, map[string]int{"parent.name": 121, "parent.privateNote": 200}) ||
		!slices.Equal(table.Sort, []records.QuerySort{{Field: "amountValue", Desc: true}}) || string(table.Filter) != `{"field":"amountValue","op":"gt","value":"20.25"}` {
		t.Fatal(table, string(table.Filter))
	}
}

func TestLegacyPresentationRelationTableWarnings(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	for _, test := range []struct {
		name, options, warning string
	}{
		{"filter", `"view":{"columns":["dueAt"],"filters":[{"field":"name","op":"is_null"},{"field":"missing","op":"eq","value":"A"}]}`, "legacy_relation_filter"},
		{"unknown filter operand", `"view":{"columns":["dueAt"],"filters":[{"field":"name","op":"eq","value":{"field":"name"}}]}`, "legacy_relation_filter"},
		{"related group", `"view":{"columns":["dueAt"],"filters":[{"field":"name","op":"is_null","relatedGroup":true}]}`, "legacy_relation_filter"},
		{"wrong literal", `"view":{"columns":["dueAt"],"filters":[{"field":"dueAt","op":"eq","value":false}]}`, "legacy_relation_filter"},
		{"invalid sort", `"view":{"columns":["dueAt"],"sort":{"field":"assignee","direction":"desc"}}`, "legacy_relation_sort"},
		{"invalid direction", `"view":{"columns":["dueAt"],"sort":{"field":"name","direction":"reverse"}}`, "legacy_relation_sort"},
		{"other views", `"view":{"columns":["dueAt"],"views":["table","kanban"]}`, "legacy_relation_view"},
		{"missing preset", `"miniTable":{"presets":{"Task":"missing"}},"view":{"columns":["dueAt"]}`, "legacy_relation_preset"},
		{"unknown column", `"view":{"columns":["removed","dueAt","assignee.missing"]}`, "legacy_placement_field"},
		{"invalid paths", `"view":{"columns":["predecessors.name","dueAt","parent.parent","parent.assignee.name"],"widths":{"predecessors.name":160}}`, "legacy_placement_field"},
		{"invalid width", `"view":{"columns":["dueAt"],"widths":{"dueAt":20}}`, "legacy_placement_size"},
	} {
		t.Run(test.name, func(t *testing.T) {
			detail := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
				"tabs":[{"id":"first","widgets":[{"kind":"relation","field":"predecessors",` + test.options + `}]}],
				"cardTabs":[{"id":"page","sectionIds":["first"]}]}`)
			result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": detail})
			if err != nil || len(result.Layouts) != 2 || !slices.Equal(result.Warnings, []string{test.warning}) {
				t.Fatal(err, result.Warnings)
			}
			switch test.warning {
			case "legacy_relation_filter":
				requireLayoutWarning(t, result, test.warning, WarningLocation{Object: "Task", Section: "detail", Field: "predecessors", Setting: "filters"})
			case "legacy_relation_sort":
				requireLayoutWarning(t, result, test.warning, WarningLocation{Object: "Task", Section: "detail", Field: "predecessors", Setting: "sort"})
			case "legacy_placement_size":
				requireLayoutWarning(t, result, test.warning, WarningLocation{Object: "Task", Section: "detail", Field: "dueAt", Setting: "widths"})
			}
			table := relationGroups(t, result.Layouts[0], 1)[0].Settings["predecessors"].Tables["Task"]
			if !slices.Equal(table.Columns, []string{"deadline"}) || len(table.Widths) != 0 || table.Filter != nil || table.Sort != nil {
				t.Fatal(table)
			}
		})
	}
}

func relationGroups(t *testing.T, layout ImportedLayout, count int) []cardGroup {
	t.Helper()
	var tabs []cardTab
	if err := json.Unmarshal(layout.Layout.Content, &tabs); err != nil || len(tabs) != 1 || len(tabs[0].Groups) != count {
		t.Fatal(err, tabs)
	}
	return tabs[0].Groups
}

func TestLegacyPresentationBoardOrderAndTotals(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{
		"stage":{"type":"enum","settings":{"options":["a","b","c"]}},
		"price":{"type":"currency","settings":{"currency":"EUR"}},"due":{"type":"date"},
		"hidden":{"type":"integer","settings":{"presentation":{"list":false}}}}}`)}})
	for _, tc := range []struct {
		field, op string
		valid     bool
	}{
		{"price", "sum", true}, {"due", "min", true}, {"name", "count", true},
		{"due", "avg", false}, {"hidden", "max", false}, {"name", "sum", false},
	} {
		total := map[string]string{"operation": tc.op, "field": tc.field}
		board := map[string]any{"enabled": true, "statusField": "stage", "columnOptions": []string{"c", "a"}, "aggregate": total}
		src := entityJSON(map[string]any{"key": "Batch", "ui": map[string]any{"recordViews": map[string]any{"kanban": board}}})
		result, err := ConvertPresentation(cat, map[string][]byte{"entity:Batch": src})
		if err != nil || len(result.Preferences) != 1 || tc.valid && len(result.Warnings) != 0 ||
			!tc.valid && !slices.Equal(result.Warnings, []string{"legacy_board_aggregate"}) {
			t.Fatal(tc, err, result.Warnings)
		}
		var view struct {
			Tabs map[string]struct {
				LaneOrder, Hidden []string
				BoardTotal        *struct{ Field, Op string }
			}
		}
		if err := json.Unmarshal(result.Preferences[0].Values["recordViews.Batch"], &view); err != nil {
			t.Fatal(err)
		}
		out := view.Tabs["board"]
		if !slices.Equal(out.LaneOrder, []string{"c", "a"}) || !slices.Equal(out.Hidden, []string{"b"}) ||
			(out.BoardTotal != nil) != tc.valid || tc.valid && (out.BoardTotal.Field != tc.field || out.BoardTotal.Op != tc.op) {
			t.Fatal(tc, out)
		}
	}
}

func TestLegacyPresentationBoardVisibility(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"old":{"type":"boolean"},"stage":{"type":"enum","settings":{"options":["a","b","c"]}}}}`)}})
	sections := map[string][]byte{
		"entity:Batch":        []byte(`{"key":"Batch","ui":{"recordViews":{"kanban":{"enabled":true,"statusField":"stage","columnOptions":["a","c"]}}}}`),
		"settings":            []byte(`{"mp_kanban_board/1":{"object_id":"Batch","status_field_id":"Batch.old"}}`),
		"instancePreferences": []byte(`{"records":{"Batch":{"hiddenKanbanColumns":["a"]}}}`),
		"preferences": entityJSON(map[string]any{"mp_user_preference/1": map[string]string{
			"user_id": records.NewID(), "values_json": `{"records":{"Batch":{"hiddenKanbanColumns":["__null","c"]}}}`,
		}}),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Preferences) != 2 || len(result.Warnings) != 0 {
		t.Fatal(err, result.Warnings)
	}
	shared, personal := string(result.Preferences[0].Values["recordViews.Batch"]), string(result.Preferences[1].Values["recordViews.Batch"])
	if !strings.Contains(shared, `"groupBy":"stage"`) || !strings.Contains(shared, `"hidden":["b","a"]`) ||
		!strings.Contains(personal, `"groupBy":"stage"`) || !strings.Contains(personal, `"hidden":["b",null,"c"]`) {
		t.Fatal(shared, personal)
	}
}

func TestLegacyPresentationGlobalCalendar(t *testing.T) {
	files := fstest.MapFS{}
	sections := map[string][]byte{}
	for _, name := range []string{"Pinned", "Excluded", "Optional"} {
		files["definition/objects/"+name+".json"] = &fstest.MapFile{Data: []byte(`{"fields":{"name":{"type":"short_text"},"starts":{"type":"date"},"custom":{"type":"date"}}}`)}
		ui := map[string]any{"recordViews": map[string]any{"calendar": map[string]any{"enabled": true, "startField": "starts"}}}
		if name != "Optional" {
			ui["globalCalendar"] = name == "Pinned"
		}
		sections["entity:"+name] = entityJSON(map[string]any{"key": name, "ui": ui})
	}
	cat := entityCatalog(t, files)
	check := func(item ImportedPreferences, optional string) {
		t.Helper()
		var config struct {
			Objects map[string]map[string]string
			Hidden  []string
			Display map[string]any
		}
		if err := json.Unmarshal(item.Values["calendar"], &config); err != nil {
			t.Fatal(err)
		}
		if config.Objects["Pinned"]["startField"] != "starts" || config.Objects["Excluded"] != nil || config.Objects["Optional"]["startField"] != optional {
			t.Fatal(config.Objects)
		}
		if slices.Contains(config.Hidden, "Pinned") || !slices.Contains(config.Hidden, "Excluded") || slices.Contains(config.Hidden, "Optional") != (optional == "") {
			t.Fatal(config.Hidden)
		}
		if optional != "" && config.Display["period"] != "month" {
			t.Fatal(config.Display)
		}
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Preferences) != 1 || len(result.Warnings) != 0 {
		t.Fatal(err, result.Warnings)
	}
	check(result.Preferences[0], "")
	sections["instancePreferences"] = []byte(`{"calendar":{"objects":[{"objectKey":"Optional"},{"objectKey":"Excluded"}],"defaultView":"month"}}`)
	user := records.NewID()
	sections["preferences"] = entityJSON(map[string]any{"mp_user_preference/1": map[string]string{
		"user_id": user, "values_json": `{"calendar":{"objects":[{"objectKey":"Pinned","mapping":{"enabled":true,"startField":"custom","endField":"starts"}},{"objectKey":"Optional","mapping":{"enabled":true,"startField":"custom","endField":"starts"}}]}}`,
	}})
	result, err = ConvertPresentation(cat, sections)
	if err != nil || len(result.Preferences) != 2 || len(result.Warnings) != 0 || result.Preferences[1].User != user {
		t.Fatal(err, result.Warnings)
	}
	check(result.Preferences[0], "starts")
	check(result.Preferences[1], "custom")
}

func TestLegacyPresentationListImplicitColumns(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{
		"starts":{"type":"date"},"privateNote":{"type":"short_text","settings":{"presentation":{"list":false}}}
	}}`)}})
	for _, test := range []struct{ settings, warningSetting string }{
		{`"widths":{"starts":170}`, ""},
		{`"widths":{"starts":170,"privateNote":180}`, "widths"},
		{`"columns":["starts","privateNote"],"widths":{"starts":170}`, "columns"},
	} {
		result, err := ConvertPresentation(cat, map[string][]byte{
			"instancePreferences": []byte(`{"records":{"Batch":{` + test.settings + `}}}`),
		})
		if err != nil || len(result.Preferences) != 1 {
			t.Fatal(test.settings, err, result.Warnings)
		}
		if test.warningSetting == "" {
			if len(result.Warnings) != 0 {
				t.Error(test.settings, result.WarningDetails)
			}
		} else {
			requireLayoutWarning(t, result, "legacy_placement_field", WarningLocation{Object: "Batch", Field: "privateNote", Section: "list", Setting: test.warningSetting})
		}
		var view struct {
			Tabs map[string]struct{ Columns []records.ViewColumn }
		}
		if err := json.Unmarshal(result.Preferences[0].Values["recordViews.Batch"], &view); err != nil {
			t.Fatal(err)
		}
		columns := view.Tabs["table"].Columns
		if !slices.Contains(columns, records.ViewColumn{Field: "starts", Width: 170}) ||
			slices.ContainsFunc(columns, func(c records.ViewColumn) bool { return c.Field == "privateNote" }) {
			t.Error(test.settings, columns)
		}
	}
}

func TestLegacyPresentationListColumnWarnings(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	for _, test := range []struct{ settings, code, field, setting string }{
		{`"columns":["name"],"widths":{"name":10}`, "legacy_placement_size", "name", "widths"},
		{`"columns":[]`, "legacy_placement_empty", "", "columns"},
	} {
		result, err := ConvertPresentation(cat, map[string][]byte{
			"instancePreferences": []byte(`{"records":{"Task":{` + test.settings + `}}}`),
		})
		if err != nil || !slices.Equal(result.Warnings, []string{test.code}) {
			t.Fatal(test.settings, err, result.Warnings)
		}
		requireLayoutWarning(t, result, test.code, WarningLocation{Object: "Task", Field: test.field, Section: "list", Setting: test.setting})
	}
}

func TestLegacyPresentationCalendarHeight(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	user := records.NewID()
	result, err := ConvertPresentation(cat, map[string][]byte{
		"entity:Task": []byte(`{"key":"Task","ui":{"recordViews":{"calendar":{"enabled":true,
			"startField":"startAt","defaultView":"day","startHour":9,"endHour":20}}}}`),
		"instancePreferences": []byte(`{"calendar":{"defaultView":"week","allDayHeight":56},
			"records":{"Task":{"allDayHeight":24}}}`),
		"preferences": entityJSON(map[string]any{"mp_user_preference/1": map[string]string{
			"user_id": user, "values_json": `{"scopes":{"calendar":{"calendar":{"startHour":7},"records":{"Task":{"allDayHeight":600}}}}}`,
		}}),
	})
	if err != nil || len(result.WarningDetails) != 0 || len(result.Preferences) != 2 {
		t.Fatal(err, result.WarningDetails, result.Preferences)
	}
	for i, height := range []int{24, 600} {
		values := result.Preferences[i].Values
		var view struct {
			Tabs map[string]struct{ Display map[string]any }
		}
		var global struct{ Display map[string]any }
		if json.Unmarshal(values["recordViews.Task"], &view) != nil || json.Unmarshal(values["calendar"], &global) != nil {
			t.Fatal(values)
		}
		display := view.Tabs["calendar"].Display
		if display["allDayHeight"] != float64(height) || display["period"] != "day" || display["startHour"] != float64(9) ||
			display["endHour"] != float64(20) || global.Display["allDayHeight"] != float64(56) ||
			global.Display["period"] != "week" || global.Display["startHour"] != float64(8-i) {
			t.Fatal(i, display, global.Display)
		}
	}
}

func TestLegacyPresentationSparsePreferences(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"},"starts":{"type":"date"}}}`)}})
	user := records.NewID()
	sections := map[string][]byte{
		"entity:Batch":        []byte(`{"key":"Batch","ui":{"recordViews":{"calendar":{"enabled":true,"startField":"starts"}}}}`),
		"instancePreferences": []byte(`{"theme":"dark","cardWidths":{"standard":840},"calendar":{"objects":[{"objectKey":"Batch"}],"endHour":19},"records":{"Batch":{"columns":["name","starts"],"widths":{"name":230},"sort":{"field":"starts","direction":"asc"}}}}`),
		"preferences": entityJSON(map[string]any{"mp_user_preference/1": map[string]string{
			"user_id": user, "values_json": `{"scopes":{"calendar":{"calendar":{"startHour":11}},"objectViews":{"records":{"Batch":{"view":"calendar"}}},"tables":{"records":{"Batch":{"sort":{"direction":"desc"},"widths":{"starts":170}}}}}}`,
		}}),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Warnings) != 0 || len(result.Preferences) != 3 {
		t.Fatal(err, result.Warnings, len(result.Preferences))
	}
	shared, personal := result.Preferences[1].Values, result.Preferences[2].Values
	if string(shared["cardWidth"]) != "840" || personal["cardWidth"] != nil {
		t.Fatal(shared, personal)
	}
	var calendar struct {
		Objects map[string]map[string]string
		Display struct{ StartHour, EndHour int }
	}
	if err := json.Unmarshal(personal["calendar"], &calendar); err != nil || calendar.Objects["Batch"]["startField"] != "starts" || calendar.Display.StartHour != 11 || calendar.Display.EndHour != 19 {
		t.Fatal(err, calendar)
	}
	var view struct {
		Tabs struct {
			Table struct {
				Columns []records.ViewColumn
				Sort    []records.QuerySort
				Mode    string
			}
		}
	}
	if err := json.Unmarshal(personal["recordViews.Batch"], &view); err != nil {
		t.Fatal(err)
	}
	table := view.Tabs.Table
	if table.Mode != "calendar" || len(table.Columns) != 2 || table.Columns[0].Width != 230 || table.Columns[1].Width != 170 || len(table.Sort) != 1 || !table.Sort[0].Desc || table.Sort[0].Field != "starts" {
		t.Fatal(table)
	}
	sections["instancePreferences"] = []byte(`{"cardWidths":{"full":1600}}`)
	result, err = ConvertPresentation(cat, sections)
	if err != nil || !slices.Contains(result.Warnings, "legacy_ui_card_width") || result.Preferences[0].Values["cardWidth"] != nil {
		t.Fatal(err, result.Warnings)
	}
}

func TestLegacyPresentationSnapshotDefaults(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	first, second := records.NewID(), records.NewID()
	sections := map[string][]byte{
		"instancePreferences": []byte(`{"cardWidths":{"standard":880},"timeZone":"Europe/Moscow","theme":"dark","calendar":{"startHour":11}}`),
		"preferences": entityJSON(map[string]any{
			"mp_user_preference/1": map[string]string{"user_id": first, "values_json": `{"theme":"system","timeZone":"UTC","cardWidths":{"standard":640,"full":1280},"calendar":{"objects":[],"startHour":8,"endHour":21}}`},
			"mp_user_preference/2": map[string]string{"user_id": second, "values_json": `{"scopes":{"localization":{"timeZone":"UTC"},"global":{"cardWidths":{"standard":640}}}}`},
		}),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Preferences) != 4 || len(result.Warnings) > 0 {
		t.Fatal(err, result.Warnings, len(result.Preferences))
	}
	snapshot, scoped := result.Preferences[2], result.Preferences[3]
	if snapshot.User != first || len(snapshot.Values) != 1 || !strings.Contains(string(snapshot.Values["calendar"]), `"startHour":11`) || !strings.Contains(string(snapshot.Values["calendar"]), `"endHour":21`) {
		t.Fatal(snapshot)
	}
	if scoped.User != second || string(scoped.Values["timeZone"]) != `"UTC"` || string(scoped.Values["cardWidth"]) != "640" {
		t.Fatal(scoped)
	}
}

func TestLegacyPresentationDashboard(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"},"amount":{"type":"integer"}}}`)}})
	prefs := []byte(`{"sidebarCollapsed":true,"cardWidths":{"standard":720,"full":1280},"dashboard":{"startTab":"main","tabs":[{"id":"main","title":"Home","widgets":[
 {"kind":"analytics","title":"Sum","id":"total","x":0,"y":0.5,"width":6,"height":3.5,"analytics":{"type":"metric","objectKey":"Batch","field":"amount","aggregate":"sum"}},
 {"kind":"analytics","title":"Activity","id":"skipped","x":6,"y":0,"width":6,"height":3,"analytics":{"type":"activity","objectKey":"Batch","filters":[{"field":"amount","op":"unsupported"}]}}]}],
 "filters":{"Batch":[{"field":"amount","op":"gt","value":10}]}}}`)
	output, err := ConvertPresentation(cat, map[string][]byte{"instancePreferences": prefs})
	if err != nil || len(output.Preferences) != 1 || !slices.Equal(output.Warnings, []string{"legacy_dashboard_filter"}) {
		t.Fatal(err, output.Warnings)
	}
	values := output.Preferences[0].Values
	if string(values["cardWidth"]) != "720" || string(values["sidebarCollapsed"]) != "true" {
		t.Fatal(values)
	}
	var dashboard struct{ Tabs []dashboardTab }
	if err := json.Unmarshal(values["dashboard"], &dashboard); err != nil || len(dashboard.Tabs) != 1 || len(dashboard.Tabs[0].Widgets) != 1 {
		t.Fatal(err, string(values["dashboard"]))
	}
	w := dashboard.Tabs[0].Widgets[0]
	if w["op"] != "sum" || w["field"] != "amount" || w["h"] != float64(7) || w["y"] != float64(1) || property(w, "filter")["value"] != float64(10) {
		t.Fatal(w)
	}
}
