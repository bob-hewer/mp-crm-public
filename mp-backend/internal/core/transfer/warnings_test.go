package transfer

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
)

func TestRestoreArchiveWarningExamples(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	sections := map[string][]byte{
		"entity:Task":         []byte(`{"key":"Task","ui":{"recordOpening":{"search":{"create":"standard_drawer"}},"recordViews":{"calendar":{"enabled":true,"startField":"dueAt","cardFields":["name"]}}}}`),
		"instancePreferences": []byte(`{"records":{"Task":{"paneWidth":230,"favoriteOverdue":true,"allDayHeight":23}}}`),
		"translations":        []byte(`{"ru":{"entities":{"Task":{"fields":{"lost":"Do not echo"}}}}}`),
	}
	view, err := ConvertPresentation(cat, sections)
	if err != nil {
		t.Fatal(err)
	}
	plan := RestorePlan{Policies: map[string]metadata.ObjectACL{}}
	if err = plan.adaptDefinitions(cat, map[string][]byte{"entity:Order": []byte(`{"key":"Order","formatVersion":2,"ui":{"recordOpenMode":"unmapped","taskDeadlineField":"due"}}`)}); err != nil {
		t.Fatal(err)
	}
	plan.SetPresentation(view)
	want := []WarningDetail{
		{"legacy_calendar_mapping", 1, []WarningLocation{{Object: "Task", Section: "calendar", Setting: "cardFields"}}},
		{"legacy_object_schedule", 1, []WarningLocation{{Object: "Order", Section: "settings", Setting: "taskDeadlineField", Field: "due"}}},
		{"legacy_record_opening", 2, []WarningLocation{{Object: "Order", Section: "settings", Setting: "recordOpenMode"}, {Object: "Task", Section: "settings", Setting: "search.create"}}},
		{"legacy_ui_calendar_height", 1, []WarningLocation{{Object: "Task", Section: "calendar", Setting: "allDayHeight"}}},
		{"legacy_ui_translation", 1, []WarningLocation{{Object: "Task", Field: "lost", Section: "translations", Setting: "ru"}}},
		{"legacy_view_options", 2, []WarningLocation{{Object: "Task", Section: "table", Setting: "favoriteOverdue"}, {Object: "Task", Section: "table", Setting: "paneWidth"}}},
	}
	if !reflect.DeepEqual(plan.WarningDetails, want) {
		t.Fatalf("got %+v", plan.WarningDetails)
	}
}

func TestRestoreArchiveWarningBounds(t *testing.T) {
	var p RestorePlan
	for _, field := range []string{"z", "x", "y", "c", "b", "a", "a", "$updatedAt", "a.name"} {
		p.WarnAt("legacy_placement_field", WarningLocation{Object: "Order", Field: field})
	}
	p.WarnAt("legacy_history", WarningLocation{Object: "private value", Field: "not a field", Role: "a@example.com", Setting: "https://example.com", Section: "bad section"})
	if len(p.WarningDetails) != 2 || len(p.WarningDetails[0].Examples) != 0 {
		t.Fatal(p.WarningDetails)
	}
	p.sortLocations()
	d := p.WarningDetails[1]
	var fields []string
	for _, ex := range d.Examples {
		fields = append(fields, ex.Field)
	}
	if d.Count != 9 || !slices.Equal(fields, []string{"$updatedAt", "a", "a.name", "b", "c", "x", "y", "z"}) {
		t.Fatal(d)
	}
}

func TestBoardDiagnosticIdentifiers(t *testing.T) {
	id := "11111111-1234-4123-a123-123456789013"
	loc := WarningLocation{Section: "kanban", Setting: "columnMismatch", RecordID: id, SavedColumn: "v:secret name", CurrentColumn: "v:new"}
	if got := loc.checked(); got.SavedColumn != "" || got.CurrentColumn != "v:new" || got.RecordID != id {
		t.Fatal(got)
	}
	loc.Section = "history"
	if got := loc.checked(); got.CurrentColumn != "" || got.RecordID != "" {
		t.Fatal(got)
	}
}

func TestAllRoleWarningLocationsSurviveMerge(t *testing.T) {
	var p RestorePlan
	var view Presentation
	for _, key := range []string{"audit.read", "automations.create", "automations.read", "automations.update", "jobs.create", "roles.create", "roles.read", "roles.update", "users.create", "users.read", "users.update"} {
		loc := WarningLocation{Role: "sales", Section: "permissions", Setting: key}
		p.WarnAt("legacy_permission_admin", loc)
		view.WarnAt("legacy_permission_admin", loc)
	}
	p.SetPresentation(view)
	d := p.WarningDetails[0]
	if d.Count != 22 || len(d.Examples) != 11 {
		t.Fatal(d)
	}
}

func TestLegacyListOverridesOldColorWarning(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"stage":{"type":"enum","settings":{"options":["a",{"key":"b","label":"Later","color":"#abcd00"}]}}}}`)}})
	for _, override := range []string{"null", `{"mode":"field","field":"stage"}`} {
		result, err := ConvertPresentation(cat, map[string][]byte{
			"entity:Batch":      []byte(`{"key":"Batch","ui":{"recordViews":{"table":{"coloring":{"mode":"conditions","rules":[{"color":"#112233"}]}}}}}`),
			"layout:Batch:list": []byte(`{"entity":"Batch","formatVersion":3,"kind":"list","blocks":[{"rows":[{"columns":[{"fields":["name"]}]}]}],"tableColoring":` + override + `}`),
		})
		if err != nil || len(result.Warnings) > 0 || len(result.Preferences) != 1 {
			t.Fatal(override, err, result.Warnings)
		}
		if strings.Contains(string(result.Preferences[0].Values["recordViews.Batch"]), `"tableColors"`) != (override != "null") {
			t.Fatal("effective coloring", override)
		}
	}
}

func TestLegacyDashboardWarningIdentifiesSourceWidget(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	prefs := []byte(`{"dashboard":{"startTab":"main","tabs":[{"id":"main","title":"Private dashboard","widgets":[
 {"kind":"analytics","id":"rows","x":0,"y":0,"width":6,"height":3,"analytics":{"type":"records","objectKey":"Task","columns":["name"]}},
 {"kind":"analytics","id":"total","x":6,"y":0,"width":6,"height":3,"analytics":{"type":"metric","objectKey":"Task","aggregate":"count","alignment":"invalid","textColor":"var(--private)"}}]}]}}`)
	view, err := ConvertPresentation(cat, map[string][]byte{"instancePreferences": prefs})
	if err != nil || len(view.WarningDetails) != 1 {
		t.Fatal(err, view.WarningDetails)
	}
	got := string(entityJSON(view.WarningDetails))
	for _, part := range []string{`"code":"legacy_dashboard_style"`, `"tab":1`, `"widget":2`, `"setting":"alignment"`, `"setting":"textColor"`} {
		if !strings.Contains(got, part) {
			t.Fatal(got)
		}
	}
	if strings.Contains(got, "private") || strings.Contains(string(view.Preferences[0].Values["dashboard"]), "private") {
		t.Fatal(got)
	}
}

func TestLegacyDashboardMetricAppearance(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	prefs := []byte(`{"dashboard":{"startTab":"main","tabs":[{"id":"main","title":"Home","widgets":[
 {"kind":"analytics","id":"default","x":0,"y":0,"width":3,"height":3,"analytics":{"type":"metric","objectKey":"Task"}},
 {"kind":"analytics","id":"total","hideTitle":true,"title":"Tasks","x":3,"y":0,"width":3,"height":3,"analytics":{"type":"metric","objectKey":"Task","alignment":"right","textColor":"#88AaDD"}},
 {"kind":"analytics","id":"center","x":6,"y":0,"width":3,"height":3,"analytics":{"type":"metric","objectKey":"Task","alignment":"center"}},
 {"kind":"analytics","id":"list","hideTitle":true,"x":9,"y":0,"width":3,"height":3,"analytics":{"type":"records","objectKey":"Task","alignment":"left","textColor":"#88AaDD"}}
 ]}]}}`)
	view, err := ConvertPresentation(cat, map[string][]byte{"instancePreferences": prefs})
	if err != nil || len(view.Warnings) != 0 || len(view.Preferences) != 1 {
		t.Fatal(err, view.Warnings)
	}
	var dashboard struct{ Tabs []dashboardTab }
	if err := json.Unmarshal(view.Preferences[0].Values["dashboard"], &dashboard); err != nil || len(dashboard.Tabs) != 1 || len(dashboard.Tabs[0].Widgets) != 4 {
		t.Fatal(err, dashboard)
	}
	w := dashboard.Tabs[0].Widgets
	if w[0]["alignment"] != "left" || w[0]["textColor"] != nil || w[0]["hideTitle"] != nil ||
		w[1]["title"] != "Tasks" || w[1]["hideTitle"] != true || w[1]["alignment"] != "right" || w[1]["textColor"] != "#88AaDD" ||
		w[2]["alignment"] != "center" || w[3]["hideTitle"] != true || w[3]["alignment"] != nil || w[3]["textColor"] != nil {
		t.Fatal(w)
	}
}

func TestLegacyAutomaticTableOrdersMappedFields(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	sections := map[string][]byte{
		"layout:Task:detail": []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
 "tabs":[{"id":"a","widgets":[{"kind":"relation","id":"rows","field":"predecessors","view":{"views":["table"]}}]}],
 "cardTabs":[{"id":"home","sectionIds":["a"]}]}`),
		"instancePreferences": []byte(`{"records":{"Task":{"relatedTables":{"rows:Task":{"columnOrder":["dueAt","missing"]}}}}}`),
	}
	view, err := ConvertPresentation(cat, sections)
	if err != nil || len(view.Layouts) != 2 {
		t.Fatal(err, view.WarningDetails)
	}
	for _, layout := range view.Layouts {
		cols := relationGroups(t, layout, 1)[0].Settings["predecessors"].Tables["Task"].ExpandedColumns
		if len(cols) == 0 || cols[0] != "deadline" {
			t.Fatal(cols)
		}
		requireLayoutWarning(t, view, "legacy_placement_field", WarningLocation{Object: "Task", Section: layout.Kind, Field: "missing", Setting: "columnOrder"})
	}
}
