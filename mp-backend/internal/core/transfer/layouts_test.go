package transfer

import (
	"encoding/json"
	"slices"
	"testing"
	"testing/fstest"
)

func requireLayoutWarning(t *testing.T, result Presentation, code string, location WarningLocation) {
	t.Helper()
	for _, issue := range result.WarningDetails {
		if issue.Code == code && slices.Contains(issue.Examples, location) {
			return
		}
	}
	t.Fatalf("missing %s at %+v in %+v", code, location, result.WarningDetails)
}

func TestLegacyLayoutTaskStatusPlacements(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	for _, test := range []struct {
		first, second string
		want          []string
	}{
		{"completed", "stageId", nil},
		{"stageId", "completed", nil},
		{"stageId", "stageId", []string{"legacy_placement_duplicate"}},
		{"completed", "completed", []string{"legacy_placement_duplicate"}},
	} {
		doc := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
			"main":{"kind":"group","children":[{"kind":"field","field":"` + test.first + `","labelWidth":112},{"kind":"field","field":"` + test.second + `","labelWidth":150}]},
			"tabs":[{"id":"summary"}],"cardTabs":[{"id":"first","sectionIds":["summary"]}]}`)
		result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": doc})
		if err != nil || len(result.Layouts) != 2 || !slices.Equal(result.Warnings, test.want) {
			t.Error(test, err, result.WarningDetails)
			continue
		}
		for _, layout := range result.Layouts {
			group := relationGroups(t, layout, 2)[0]
			if !slices.Equal(slices.Concat(group.Rows...), []string{"status"}) || group.Settings["status"].LabelWidth != 112 {
				t.Fatal(test, group)
			}
		}
	}
}

func TestLegacyLayoutRelatedViewAvailability(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{
		"definition/objects/Artist.json": {Data: []byte(`{"fields":{"contacts":{"type":"relation_many"},"other":{"type":"relation_many"}},
			"relations":{"contacts":{"targets":["Contact"]},"other":{"targets":["Contact"]}}}`)},
		"definition/objects/Contact.json": {Data: []byte(`{"fields":{"artists":{"type":"relation_many"},"active":{"type":"boolean"},"starts":{"type":"date"}},
			"relations":{"artists":{"targets":["Artist"],"inverseOf":"contacts"}}}`)},
	})
	const board = `"kanban":{"enabled":true,"statusField":"active"}`
	for _, test := range []struct {
		field, views, setting string
	}{
		{"contacts", "", ""},
		{"other", board, ""},
		{"contacts", board, "kanban"},
		{"contacts", `"calendar":{"enabled":true,"startField":"starts"}`, "calendar"},
	} {
		result, err := ConvertPresentation(cat, map[string][]byte{
			"entity:Contact": []byte(`{"key":"Contact","ui":{"recordViews":{` + test.views + `}}}`),
			"layout:Artist:detail": []byte(`{"entity":"Artist","kind":"detail","formatVersion":5,
				"tabs":[{"id":"details","widgets":[{"kind":"relation","id":"a","field":"` + test.field + `",
					"view":{"views":["table","kanban","calendar"],"cardFields":["name"],"calendarFields":["name"],"columns":["name"],
						"sort":{"field":"name","direction":"desc"},"filters":[{"field":"active","op":"eq","value":true}]}}]}],
				"cardTabs":[{"id":"home","sectionIds":["details"]}]}`),
		})
		if err != nil || len(result.Layouts) != 2 {
			t.Fatal(test, err)
		}
		if test.setting == "" {
			if len(result.Warnings) != 0 {
				t.Error(test, result.WarningDetails)
			}
		} else {
			requireLayoutWarning(t, result, "legacy_relation_view", WarningLocation{Object: "Artist", Section: "detail", Field: test.field, Setting: test.setting})
		}
		for _, layout := range result.Layouts {
			table := relationGroups(t, layout, 1)[0].Settings[test.field].Tables["Contact"]
			if !slices.Equal(table.Columns, []string{"name"}) || len(table.Sort) != 1 || table.Sort[0].Field != "name" ||
				!table.Sort[0].Desc || string(table.Filter) != `{"field":"active","op":"eq","value":true}` {
				t.Fatal(test, table, string(table.Filter))
			}
		}
	}
}

func TestLegacyLayoutTaskFixedTemplateFields(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	const deadline = `{"kind":"field","field":"dueAt","height":1}`
	const fixed = deadline + `,{"kind":"field","field":"descriptionMarkdown","y":1,"height":1},{"kind":"field","field":"tags","y":2,"height":1}`
	for _, test := range []struct{ main, inbox string }{{fixed, deadline}, {deadline, fixed}} {
		doc := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
			"main":{"kind":"group","children":[` + test.main + `]},
			"taskListTemplates":{"inbox":[` + test.inbox + `]},
			"tabs":[{"id":"details"}],"cardTabs":[{"id":"home","sectionIds":["details"]}]}`)
		result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": doc})
		if err != nil || len(result.Layouts) != 2 || len(result.Warnings) != 0 {
			t.Fatal(err, result.WarningDetails)
		}
		for _, layout := range result.Layouts {
			if !slices.Equal(layout.Layout.Fields, []string{"deadline", "description", "tags"}) {
				t.Fatal(layout.Layout.Fields)
			}
		}
	}
}

func TestLegacyLayoutTaskTemplatesWithoutMainGroup(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	result, err := ConvertPresentation(cat, map[string][]byte{
		"layout:Task:detail": []byte(`{"entity":"Task","kind":"detail","formatVersion":4,"left":["dueAt"],
			"taskListTemplates":{"inbox":[{"kind":"field","field":"priority"}]},"tabs":[{"id":"details"}]}`),
	})
	if err != nil || len(result.Layouts) != 2 || len(result.Warnings) != 0 {
		t.Fatal(err, result.WarningDetails)
	}
	for _, layout := range result.Layouts {
		if !slices.Equal(layout.Layout.Fields, []string{"deadline"}) {
			t.Fatal(layout.Layout.Fields)
		}
	}
}

func TestLegacyLayoutUnusedTaskOpening(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{
		"definition/objects/Service.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"}}}`)},
	})
	result, err := ConvertPresentation(cat, map[string][]byte{
		"entity:Service": []byte(`{"key":"Service","ui":{"recordOpening":{"taskList":{"view":"full_modal"},"table":{"view":"standard_modal"}}}}`),
	})
	if err != nil || len(result.Warnings) != 0 || len(result.Preferences) != 1 {
		t.Fatal(err, result.WarningDetails)
	}
	if got := string(result.Preferences[0].Values["recordOpening.Service"]); got != `{"table":{"create":"dialog","view":"dialog"}}` {
		t.Fatal(got)
	}
}

func TestLegacyLayoutHiddenTagMembership(t *testing.T) {
	files := fstest.MapFS{}
	cat := publishEntities(t, entityCatalog(t, files), files, map[string][]byte{
		"entity:Tag": []byte(`{"formatVersion":2,"key":"Tag","titleField":"name","fields":{"name":{"type":"short_text"}}}`),
		"entity:Contact": []byte(`{"formatVersion":2,"key":"Contact","titleField":"name","fields":{
			"name":{"type":"short_text"},
			"tags":{"type":"relation_many","presentation":{"list":false,"create":false,"detail":false,"compact":false,"layoutEditor":false,"copyable":false}},
			"privateNote":{"type":"short_text","presentation":{"list":false}}
		},"relations":{"tags":{"kind":"many_to_many","sourceField":"tags","target":"Tag"}}}`),
	})
	result, err := ConvertPresentation(cat, map[string][]byte{
		"layout:Contact:list": []byte(`{"entity":"Contact","kind":"list","formatVersion":3,
			"blocks":[{"rows":[{"columns":[{"fields":["name","tags","privateNote"]}]}]}]}`),
	})
	if err != nil || len(result.Preferences) != 1 || len(result.WarningDetails) != 1 || result.WarningDetails[0].Count != 1 {
		t.Fatal(err, result.WarningDetails)
	}
	requireLayoutWarning(t, result, "legacy_placement_field", WarningLocation{Object: "Contact", Section: "list", Field: "privateNote", Setting: "columns"})
	var view struct {
		Tabs map[string]struct{ Columns []struct{ Field string } }
	}
	if err := json.Unmarshal(result.Preferences[0].Values["recordViews.Contact"], &view); err != nil {
		t.Fatal(err)
	}
	if columns := view.Tabs["table"].Columns; len(columns) != 1 || columns[0].Field != "name" {
		t.Fatal(columns)
	}
}

func TestLegacyMobileLayouts(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	const desktop = `{"entity":"Task","kind":"create","formatVersion":2,
		"blocks":[{"rows":[{"columns":[{"fields":["name","dueAt","status"]}]}]}]}`
	for _, test := range []struct {
		fields   string
		desktop  bool
		want     []string
		warnings []string
	}{
		{`["dueAt","name","rollUpDueDate","status"]`, true, []string{"deadline", "status"}, nil},
		{`["status","dueAt"]`, true, []string{"deadline", "status"}, []string{"legacy_layout_mobile"}},
		{`["status","dueAt"]`, false, []string{"status", "deadline"}, nil},
	} {
		sections := map[string][]byte{"layout:Task:mobile_create": []byte(`{"entity":"Task","kind":"mobile_create","formatVersion":2,"fields":` + test.fields + `}`)}
		if test.desktop {
			sections["layout:Task:create"] = []byte(desktop)
		}
		result, err := ConvertPresentation(cat, sections)
		if err != nil || !slices.Equal(result.Warnings, test.warnings) || len(result.Layouts) != 1 ||
			result.Layouts[0].Kind != "create" || !slices.Equal(result.Layouts[0].Layout.Fields, test.want) {
			t.Fatal(test, err, result.Warnings, result.Layouts)
		}
	}
}

func TestLegacyTaskTemplates(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	for _, test := range []struct {
		scope    string
		warnings []string
		fields   []string
	}{
		{"all", nil, []string{"deadline"}},
		{"inbox", []string{"legacy_layout_task_scope", "legacy_layout_task_template"}, []string{}},
	} {
		doc := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
			"taskFieldScopes":{"dueAt":"` + test.scope + `"},
			"main":{"kind":"group","children":[{"kind":"field","field":"name"},{"kind":"field","field":"rollUpDueDate"}]},
			"taskListTemplates":{"inbox":[{"kind":"field","id":"due","field":"dueAt","labelWidth":112}]},
			"tabs":[{"id":"summary"}],"cardTabs":[{"id":"first","sectionIds":["summary"]}]}`)
		result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": doc})
		if err != nil || !slices.Equal(result.Warnings, test.warnings) || len(result.Layouts) != 2 {
			t.Fatal(test.scope, err, result.Warnings)
		}
		if test.scope == "inbox" {
			requireLayoutWarning(t, result, "legacy_layout_task_scope", WarningLocation{Object: "Task", Field: "dueAt", Section: "detail", Setting: "taskFieldScopes"})
			requireLayoutWarning(t, result, "legacy_layout_task_template", WarningLocation{Object: "Task", Section: "detail", Setting: "taskListTemplates"})
		}
		for _, layout := range result.Layouts {
			if !slices.Equal(layout.Layout.Fields, test.fields) {
				t.Fatal(test.scope, layout.Layout.Fields)
			}
			if test.scope == "all" && relationGroups(t, layout, 2)[0].Settings["deadline"].LabelWidth != 112 {
				t.Fatal("lost placement inherited from a task template")
			}
		}
	}
}

func TestLegacyLayoutBookingAccess(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	for _, object := range []string{"Performer", "PlanningResource"} {
		doc := []byte(`{"entity":"` + object + `","kind":"detail","formatVersion":5,
			"tabs":[{"id":"summary","widgets":[{"kind":"field","field":"name"}]}],
			"cardTabs":[{"id":"first","sectionIds":["summary"],"services":["bookingAccess"]}]}`)
		result, err := ConvertPresentation(cat, map[string][]byte{"layout:" + object + ":detail": doc})
		if err != nil || len(result.Warnings) != 0 || len(result.Layouts) != 2 {
			t.Fatal(object, err, result.Warnings)
		}
		for _, layout := range result.Layouts {
			if layout.Object != "PlanningResource" || !slices.Equal(layout.Layout.Fields, []string{"allBookingUsers", "bookingUsers", "allManagers", "managers"}) {
				t.Fatal(object, layout.Layout.Fields)
			}
		}
	}
}

func TestLegacyLayoutWidgetWarnings(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	doc := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
		"tabs":[{"id":"summary","titleKey":"unknown","widgets":[
			{"kind":"field","field":"name"},
			{"kind":"relation","field":"lists","view":{"views":["table"]}},
			{"kind":"analytics","analytics":{"type":"metric","objectKey":"Task"}},
			{"kind":"other"}]}],
		"cardTabs":[{"id":"empty","title":"Empty","services":["bookingAccess","resourceLoad"]},
			{"id":"first","sectionIds":["summary"],"services":["resources","other"]}],"startCardTab":"empty"}`)
	result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": doc})
	want := []string{"legacy_layout_analytics", "legacy_layout_relation", "legacy_layout_resources", "legacy_layout_service", "legacy_layout_title", "legacy_layout_widget"}
	if err != nil || !slices.Equal(result.Warnings, want) || len(result.Layouts) != 2 {
		t.Fatal(err, result.Warnings)
	}
	requireLayoutWarning(t, result, "legacy_layout_resources", WarningLocation{Object: "Task", Section: "detail", Setting: "resources"})
	requireLayoutWarning(t, result, "legacy_layout_relation", WarningLocation{Object: "Task", Field: "lists", Section: "detail", Setting: "view"})
	requireLayoutWarning(t, result, "legacy_layout_analytics", WarningLocation{Object: "Task", Section: "detail", Setting: "analytics"})
	for _, layout := range result.Layouts {
		var tabs []cardTab
		if err := json.Unmarshal(layout.Layout.Content, &tabs); err != nil || len(tabs) != 2 || !tabs[0].Start ||
			tabs[0].Title != "Empty" || len(tabs[0].Groups) != 1 || tabs[0].Groups[0].Rows == nil ||
			!slices.Equal(layout.Layout.Fields, []string{"list"}) {
			t.Fatal(err, tabs, layout.Layout.Fields)
		}
	}
}
