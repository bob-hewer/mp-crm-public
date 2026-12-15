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
