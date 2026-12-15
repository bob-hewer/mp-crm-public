package transfer

import (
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
		"instancePreferences": []byte(`{"records":{"Task":{"paneWidth":230,"favoriteOverdue":true,"allDayHeight":56}}}`),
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
	d := p.WarningDetails[1]
	var fields []string
	for _, ex := range d.Examples {
		fields = append(fields, ex.Field)
	}
	if d.Count != 9 || !slices.Equal(fields, []string{"$updatedAt", "a", "a.name", "b", "c"}) {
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
 {"kind":"analytics","id":"total","x":6,"y":0,"width":6,"height":3,"analytics":{"type":"metric","objectKey":"Task","aggregate":"count","alignment":"right"}}]}]}}`)
	view, err := ConvertPresentation(cat, map[string][]byte{"instancePreferences": prefs})
	if err != nil || len(view.WarningDetails) != 1 {
		t.Fatal(err, view.WarningDetails)
	}
	got := string(entityJSON(view.WarningDetails))
	for _, part := range []string{`"code":"legacy_dashboard_style"`, `"tab":1`, `"widget":2`, `"setting":"alignment"`} {
		if !strings.Contains(got, part) {
			t.Fatal(got)
		}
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
