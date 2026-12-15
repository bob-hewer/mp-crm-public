package transfer

import (
	"encoding/json"
	"reflect"
	"slices"
	"testing"
	"testing/fstest"
)

func TestLegacyPresentationDashboardDates(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{
		"definition/objects/Batch.json": {Data: []byte(`{"fields":{"day":{"type":"date"},"finish":{"type":"datetime"},"active":{"type":"boolean"}}}`)},
	})
	prefs := []byte(`{"dashboard":{"startTab":"main","tabs":[{"id":"main","title":"Home","widgets":[
		{"id":"start","kind":"analytics","x":0,"y":0,"width":4,"height":3,"analytics":{"type":"metric","objectKey":"Batch","field":"day","aggregate":"min"}},
		{"id":"end","kind":"analytics","x":4,"y":0,"width":4,"height":3,"analytics":{"type":"metric","objectKey":"Batch","field":"finish","aggregate":"max"}},
		{"id":"invalid","kind":"analytics","x":8,"y":0,"width":4,"height":3,"analytics":{"type":"metric","objectKey":"Batch","field":"finish","aggregate":"avg"}},
		{"id":"latest","kind":"analytics","x":0,"y":3,"width":12,"height":4,"analytics":{"type":"chart","objectKey":"Batch","field":"finish","aggregate":"max","groupBy":"active",
			"filters":[{"field":"name","op":"contains","value":"VIP"}]}},
		{"id":"counts","kind":"analytics","x":0,"y":7,"width":12,"height":3,"analytics":{"type":"chart","objectKey":"Batch","groupBy":"active","legend":"below"}}
	]}]}}`)
	result, err := ConvertPresentation(cat, map[string][]byte{"instancePreferences": prefs})
	if err != nil || len(result.Preferences) != 1 || !slices.Equal(result.Warnings, []string{"legacy_dashboard_chart_table", "legacy_dashboard_widget"}) {
		t.Fatal(err, result.Warnings)
	}
	var dashboard struct{ Tabs []dashboardTab }
	if err := json.Unmarshal(result.Preferences[0].Values["dashboard"], &dashboard); err != nil || len(dashboard.Tabs) != 1 || len(dashboard.Tabs[0].Widgets) != 4 {
		t.Fatal(err, dashboard.Tabs)
	}
	widgets := dashboard.Tabs[0].Widgets
	if widgets[0]["op"] != "min" || widgets[0]["field"] != "day" || widgets[1]["op"] != "max" || widgets[1]["field"] != "finish" || widgets[3]["kind"] != "horizontal" {
		t.Fatal(widgets)
	}
	want := map[string]any{
		"groupBy": []any{"active"}, "measures": []any{map[string]any{"op": "max", "field": "finish"}},
	}
	w := widgets[2]
	if w["kind"] != "summary" || !reflect.DeepEqual(w["summary"], want) || property(w, "filter")["value"] != "VIP" ||
		w["op"] != nil || w["group"] != nil || w["field"] != nil {
		t.Fatal(w)
	}
}

func TestLegacyPresentationPipelineMetric(t *testing.T) {
	sections := pipelineSections()
	files := fstest.MapFS{}
	data := pipelineSections()
	if err := preparePipelines(data); err != nil {
		t.Fatal(err)
	}
	cat := publishEntities(t, entityCatalog(t, files), files, data)
	const spec = `"pipelineMetric":{"operation":"stage_duration_avg","pipelineId":"11111111-1234-4123-a123-123456789013","stageId":"11111111-1234-4123-a123-123456789015","from":"2026-01-01T00:00:00Z"}`
	sections["instancePreferences"] = []byte(`{"dashboard":{"startTab":"main","tabs":[{"id":"main","title":"Home","widgets":[
		{"id":"time","kind":"analytics","x":0,"y":0,"width":4,"height":3,"analytics":{"type":"chart","objectKey":"Deal",` + spec + `}}
	]}]}}`)
	sections["layout:Deal:detail"] = []byte(`{"entity":"Deal","kind":"detail","formatVersion":5,
		"tabs":[{"id":"info","widgets":[{"kind":"analytics","id":"measure","analytics":{"type":"metric","objectKey":"Deal",` + spec + `}}]}],
		"cardTabs":[{"id":"first","sectionIds":["info"]}]}`)
	got, err := ConvertPresentation(cat, sections)
	if err != nil || len(got.Warnings) != 0 || len(got.Layouts) == 0 || len(got.Preferences) == 0 {
		t.Fatal(err, got.Warnings)
	}
	check := func(item map[string]any, kind string) {
		t.Helper()
		metric, _ := item["pipelineMetric"].(map[string]any)
		if item["kind"] != kind || item["op"] != nil || item["group"] != nil || metric["operation"] != "stage_duration_avg" ||
			metric["field"] != "status" || metric["stage"] != "won" || metric["from"] != "2026-01-01T00:00:00Z" {
			t.Fatal(item)
		}
	}
	var dashboard struct{ Tabs []dashboardTab }
	if err := json.Unmarshal(got.Preferences[0].Values["dashboard"], &dashboard); err != nil || len(dashboard.Tabs) != 1 || len(dashboard.Tabs[0].Widgets) != 1 {
		t.Fatal(err, dashboard.Tabs)
	}
	check(dashboard.Tabs[0].Widgets[0], "horizontal")
	for _, layout := range got.Layouts {
		var tabs []cardTab
		if err := json.Unmarshal(layout.Layout.Content, &tabs); err != nil || len(tabs) == 0 || len(tabs[0].Groups) == 0 {
			t.Fatal(err)
		}
		card := tabs[0].Groups[0].Analytics
		if card["currentRecord"] != true {
			t.Fatal(card)
		}
		check(card, "metric")
	}
}
