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
