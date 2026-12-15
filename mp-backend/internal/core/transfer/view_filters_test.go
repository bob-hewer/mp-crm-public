package transfer

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

func TestLegacyPresentationDynamicFilters(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"lines":{"type":"relation_many"},"starts":{"type":"date"},"ends":{"type":"date"},"owner":{"type":"relation"},"amount":{"type":"currency","settings":{"currency":"RUB"}}},"relations":{"lines":{"targets":["Batch"]},"owner":{"targets":["User"]}}}`)}})
	conditions := `[{"field":"owner","op":"has","value":{"$context":"current_user"}},{"field":"starts","op":"lte","value":{"$context":"current_date","timeZone":"Europe/Moscow"}},{"field":"ends","op":"gte","value":{"$field":"starts","$scope":"record"}},{"field":"name","op":"ne","value":{"$field":"owner.username"}},{"field":"amount","op":"gte","value":"1.00"}]`
	sections := map[string][]byte{
		"layout:Batch:detail": []byte(`{"entity":"Batch","kind":"detail","formatVersion":5,"tabs":[{"id":"a","widgets":[{"kind":"relation","field":"lines","view":{"views":["table"],"colors":{},"filters":` + conditions + `}}]}],"cardTabs":[{"id":"home","sectionIds":["a"]}]}`),
		"instancePreferences": []byte(`{"records":{"Batch":{"sort":{"field":"amount","direction":"desc"}}},"dashboard":{"startTab":"main","tabs":[{"id":"main","title":"Home","widgets":[{"id":"sum","kind":"analytics","title":"Amount","x":0,"y":0,"width":6,"height":3,"analytics":{"type":"metric","objectKey":"Batch","alignment":"left","aggregate":"sum","field":"amount","filters":` + conditions + `}}]}]}}`),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Warnings) > 0 || len(result.Layouts) == 0 || len(result.Preferences) != 1 {
		t.Fatal(err, result.Warnings)
	}
	filter := relationGroups(t, result.Layouts[0], 1)[0].Settings["lines"].Tables["Batch"].Filter
	for _, part := range []string{`"value":{"context":"actor"}`, `"value":{"context":"today","timeZone":"Europe/Moscow"}`, `"value":{"field":"starts"}`, `"field":"owner.login"`, `"field":"amountValue"`} {
		if !strings.Contains(string(filter), part) {
			t.Fatal(part, string(filter))
		}
	}
	prefs := result.Preferences[0].Values
	if !strings.Contains(string(prefs["dashboard"]), string(filter)) || !strings.Contains(string(prefs["recordViews.Batch"]), `"field":"amountValue"`) {
		t.Fatal(string(prefs["dashboard"]), string(prefs["recordViews.Batch"]))
	}
}

func TestLegacyPresentationViewWarnings(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"starts":{"type":"date"},"stage":{"type":"enum","settings":{"options":["a",{"key":"b","label":"Later","color":"#abcd00"}]}}}}`)}})
	sections := map[string][]byte{
		"entity:Batch": []byte(`{"key":"Batch","ui":{"recordViews":{"table":{"coloring":{"mode":"conditions","rules":[]}},"kanban":{"enabled":true,"statusField":"stage","aggregate":{},"columnOptions":["a","b"],"createInOptions":[],"coloring":{"mode":"field","field":"stage"}},"calendar":{"enabled":true,"startField":"starts","coloring":{"mode":"field","field":"stage"},"cardFields":[],"allDayField":""}}}}`),
		"settings":     []byte(`{"mp_kanban_position/1":{"object_id":"Batch","status_field_id":"Batch.stage","rank_value":0},"mp_kanban_position/2":{}}`),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Warnings) > 0 || len(result.Preferences) != 1 {
		t.Fatal(err, result.Warnings)
	}
	prefs := string(result.Preferences[0].Values["recordViews.Batch"])
	if !strings.Contains(prefs, `"boardColors":{"field":"stage","mode":"field"}`) || !strings.Contains(prefs, `"colorField":"stage"`) {
		t.Fatal(prefs)
	}
	sections["settings"] = []byte(`{"mp_kanban_position/1":{"object_id":"Batch","status_field_id":"Batch.stage","rank_value":100,"record_id":"` + records.NewID() + `","column_key":"v:a"}}`)
	sections["entity:Batch"] = []byte(`{"key":"Batch","ui":{"recordViews":{"table":{"coloring":{"mode":"conditions","rules":[{"filters":[{"field":"name","op":"is_null"}],"color":"#abcd00"}]}},"kanban":{"enabled":true,"statusField":"stage","columnOptions":["b","a"],"aggregate":{"operation":"sum","field":"amount"},"createInOptions":["b"]}}}}`)
	sections["instancePreferences"] = []byte(`{"records":{"Batch":{"sort":{"field":"unknown","direction":"desc"}}}}`)
	result, err = ConvertPresentation(cat, sections)
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_board_aggregate", "legacy_board_columns", "legacy_board_create", "legacy_board_position", "legacy_view_color", "legacy_view_sort"}) {
		t.Fatal(err, result.Warnings)
	}
}

func TestLegacyPresentationSavedLinks(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"owner":{"type":"relation"},"parent":{"type":"parent"}},"relations":{"owner":{"targets":["User"]},"parent":{"targets":["Batch","User"]}}}`)}})
	old, admin, id := records.NewID(), records.NewID(), records.NewID()
	conditions := `[{"field":"$createdBy","op":"eq","value":"` + old + `"},{"field":"parent","op":"not_has","value":{"objectKey":"User","recordId":"` + old + `"}},{"field":"owner","op":"eq","value":{"objectKey":"User","recordId":"` + old + `"}},{"field":"name","op":"eq","value":"` + old + `"}]`
	source := map[string][]byte{
		"preferences":         entityJSON(map[string]any{"mp_filter_preset/1": map[string]any{"object_id": "Batch", "name": "Admin", "shared": true, "owner_id": admin, "id": id, "conditions": conditions}}),
		"instancePreferences": []byte(`{"dashboard":{"startTab":"main","tabs":[{"id":"main","title":"Home","widgets":[{"kind":"analytics","title":"Count","id":"total","x":0,"y":0,"width":6,"height":3,"analytics":{"type":"metric","objectKey":"Batch","presetId":"` + id + `"}}]}]}}`),
	}
	plan := RestorePlan{Identities: map[string]string{old: admin}, Sections: source}
	result, err := plan.ConvertPresentation(cat)
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_dashboard_filter"}) || len(result.Views) != 1 {
		t.Fatal(err, result.Warnings)
	}
	data := string(result.Views[0].Spec.Filter)
	if strings.Count(data, admin) != 3 || strings.Count(data, old) != 1 || !strings.Contains(data, `"field":"parent:User"`) || !strings.Contains(data, `"op":"not"`) {
		t.Fatal(data)
	}
	shared := result.Preferences[len(result.Preferences)-1].Values["dashboard"]
	if !json.Valid(shared) || strings.Contains(string(shared), admin) || !strings.Contains(string(shared), `"widgets":[]`) {
		t.Fatal(string(shared))
	}
}

func TestLegacyPresentationExpandedTableDefaults(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"lines":{"type":"relation_many"},"starts":{"type":"date"},"ends":{"type":"date"},"owner":{"type":"relation"}},"relations":{"lines":{"targets":["Batch"]},"owner":{"targets":["User"]}}}`)}})
	sections := map[string][]byte{
		"layout:Batch:detail": []byte(`{"entity":"Batch","kind":"detail","formatVersion":5,
		"tabs":[{"id":"a","widgets":[{"kind":"relation","id":"rows","field":"lines","view":{"views":["table"],"columns":["name","starts","ends"],"widths":{"name":150,"ends":220},"filters":[{"field":"ends","op":"gt","value":{"$expr":"currentRecord.values.starts"}}]}}]}],
		"cardTabs":[{"id":"home","sectionIds":["a"]}]}`),
		"instancePreferences": []byte(`{"records":{"Batch":{"relatedTables":{"rows:Batch":{"columns":["name","starts","owner.username"],"columnOrder":["owner.username","starts"],"widths":{"name":180,"owner.username":250}}}}}}`),
		"preferences": entityJSON(map[string]any{"mp_user_preference/1": map[string]string{
			"user_id": records.NewID(), "values_json": `{"records":{"Batch":{"relatedTables":{"rows:Batch":{"widths":{"name":999}}}}}}`,
		}}),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Layouts) == 0 || !slices.Equal(result.Warnings, []string{"legacy_relation_personal"}) {
		t.Fatal(err, result.Warnings)
	}
	for _, layout := range result.Layouts {
		table := relationGroups(t, layout, 1)[0].Settings["lines"].Tables["Batch"]
		if !slices.Equal(table.Columns, []string{"name", "starts", "ends"}) || table.Widths["name"] != 150 ||
			!slices.Equal(table.ExpandedColumns, []string{"owner.login", "starts", "name"}) ||
			table.ExpandedWidths["name"] != 180 || table.ExpandedWidths["owner.login"] != 250 || table.ExpandedWidths["ends"] != 220 ||
			!strings.Contains(string(table.Filter), `"value":{"field":"starts"}`) {
			t.Fatal(table)
		}
	}
}

func TestLegacyPresentationDashboardDefaults(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"count":{"type":"integer"},"active":{"type":"boolean"}}}`)}})
	sections := map[string][]byte{
		"layout:Batch:list": []byte(`{"entity":"Batch","kind":"list","formatVersion":3,"blocks":[{"rows":[{"columns":[{"fields":["name","count"]}]}]}]}`),
		"instancePreferences": []byte(`{"records":{"Batch":{"columns":["active"],"favoriteOverdue":false,"hideTaskStageHint":false,"metricPresets":{"overdue":null},"relatedTables":{},"cardRelatedFields":[]}},
		"dashboard":{"startTab":"main","tabs":[{"id":"main","title":"Home","widgets":[
			{"kind":"analytics","id":"rows","x":0,"y":0,"width":6,"height":3,"analytics":{"type":"records","objectKey":"Batch","relationField":"unused","aggregate":"sum","filters":[{"field":"count","op":"gt","value":9007199254740991}]}},
			{"kind":"analytics","id":"chart","x":6,"y":0,"width":6,"height":3,"analytics":{"type":"chart","objectKey":"Batch","groupBy":"active","chart":"column","legend":"hover"}}
		]}]}}`),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Warnings) > 0 || len(result.Preferences) != 1 {
		t.Fatal(err, result.Warnings)
	}
	data := string(result.Preferences[0].Values["dashboard"])
	for _, part := range []string{`"fields":["name","count"]`, `"kind":"table"`, `"value":9007199254740991`, `"group":"active"`, `"kind":"bar"`} {
		if !strings.Contains(data, part) {
			t.Fatal(part, data)
		}
	}
}

func TestLegacyPresentationDashboardLimits(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"count":{"type":"integer"},"active":{"type":"boolean"}}}`)}})
	repeat := func(n int) string {
		const item = `{"field":"name","op":"not_contains","value":"x"}`
		return "[" + strings.Repeat(item+",", n-1) + item + "]"
	}
	id := records.NewID()
	sections := map[string][]byte{
		"preferences": entityJSON(map[string]any{"mp_filter_preset/1": map[string]any{"object_id": "Batch", "name": "Hidden", "shared": true, "id": id, "owner_id": records.NewID(), "conditions": repeat(16)}}),
		"instancePreferences": []byte(`{"dashboard":{"startTab":"main","tabs":[{"id":"main","title":"Home","widgets":[
			{"kind":"analytics","id":"bad","x":0,"y":0,"width":6,"height":3,"analytics":{"type":"records","objectKey":"Batch","presetId":"` + id + `","filters":` + repeat(16) + `}},
			{"kind":"analytics","id":"good","x":6,"y":0,"width":6,"height":3,"analytics":{"type":"metric","objectKey":"Batch","presetId":"` + id + `","filters":` + repeat(1) + `}},
			{"kind":"analytics","id":"fraction","x":0,"y":3,"width":6,"height":3,"analytics":{"type":"metric","objectKey":"Batch","filters":[{"field":"count","op":"gt","value":9007199254740991.1}]}}
		]}]}}`),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_dashboard_filter"}) || len(result.Views) != 1 || len(result.Preferences) != 1 {
		t.Fatal(err, result.Warnings)
	}
	data := string(result.Preferences[0].Values["dashboard"])
	if strings.Contains(data, `"bad"`) || strings.Contains(data, `"fraction"`) || !strings.Contains(data, `"good"`) || strings.Count(data, `"contains"`) != 17 {
		t.Fatal(data)
	}
}

func TestLegacyPresentationHiddenListFields(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"qty":{"type":"integer","settings":{"presentation":{"list":false}}},"active":{"type":"boolean","settings":{"presentation":{"list":false}}}}}`)}})
	sections := map[string][]byte{
		"entity:Batch":      []byte(`{"key":"Batch","ui":{"recordViews":{"kanban":{"enabled":true,"statusField":"active"}}}}`),
		"layout:Batch:list": []byte(`{"entity":"Batch","kind":"list","formatVersion":3,"blocks":[{"rows":[{"columns":[{"fields":["name","qty"]}]}]}]}`),
		"instancePreferences": []byte(`{"records":{"Batch":{"kanbanFields":["name","active"],"sort":{"field":"qty","direction":"asc"}}},"dashboard":{"startTab":"main","tabs":[{"id":"main","title":"Home","widgets":[
			{"kind":"analytics","id":"chart","x":0,"y":0,"width":6,"height":3,"analytics":{"type":"chart","objectKey":"Batch","groupBy":"active"}},
			{"kind":"analytics","id":"total","x":6,"y":0,"width":6,"height":3,"analytics":{"type":"metric","objectKey":"Batch","aggregate":"sum","field":"qty"}},
			{"kind":"analytics","id":"rows","x":0,"y":3,"width":6,"height":3,"analytics":{"type":"records","objectKey":"Batch","columns":["qty","name"]}}
		]}]}}`),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_board_group", "legacy_dashboard_widget", "legacy_placement_field", "legacy_view_sort"}) || len(result.Preferences) != 1 {
		t.Fatal(err, result.Warnings)
	}
	doc := string(entityJSON(result.Preferences[0].Values))
	if strings.Contains(doc, "active") || strings.Contains(doc, "qty") || strings.Contains(doc, "groupBy") || strings.Contains(doc, `"metric"`) || !strings.Contains(doc, `"fields":["name"]`) {
		t.Fatal(doc)
	}
}

func TestLegacyQuickFilterDefault(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	for _, incremental := range []bool{true, false} {
		result, err := ConvertPresentation(cat, map[string][]byte{
			"preferences": entityJSON(map[string]any{"mp_filter_preset/1": map[string]any{
				"object_id": "Task", "name": "Open", "owner_id": records.NewID(), "id": records.NewID(),
				"conditions": `[{"field":"name","op":"eq","value":"Planning"}]`, "incremental": incremental,
			}}),
		})
		if err != nil || len(result.Views) != 1 || slices.Contains(result.Warnings, "legacy_filter_incremental") == incremental {
			t.Fatal(incremental, err, result.Warnings)
		}
	}
}
