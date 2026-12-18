package transfer

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/expressions"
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
	c := cardBuilder{presentationBuilder: &presentationBuilder{cat: cat}}
	year, ok := c.tableFilter("Batch", []byte(`[{"field":"ends","op":"eq","value":{"$context":"current_year","timeZone":"Europe/Moscow"}}]`))
	if !ok || !strings.Contains(string(year), `"value":{"context":"currentYear","timeZone":"Europe/Moscow"}`) {
		t.Fatal("lost year or zone", string(year))
	}
	raw, ok := c.tableFilter("Batch", []byte(`[{"field":"starts","op":"ne","value":{"$context":"current_date"}}]`))
	n, err := expressions.Parse(raw, "")
	if !ok || err != nil || !n.UsesClock() {
		t.Fatal(err, string(raw))
	}
	env := expressions.Environment{Now: time.Unix(1, 0)}
	got, err := env.Evaluate(n, func(string) (expressions.Value, error) {
		return expressions.Value{Kind: "date"}, nil
	})
	if err != nil || got != expressions.False {
		t.Fatal("empty date matched a dynamic comparison", got, err, string(raw))
	}
}

func TestLegacyTaskOutcomeFilters(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	c := cardBuilder{presentationBuilder: &presentationBuilder{cat: cat}}
	for _, test := range []struct{ op, value, want string }{
		{"eq", `"open"`, `"value":["open","in_progress"]`},
		{"ne", `"failure"`, `"value":["cancelled"]`},
		{"in", `["success","failure"]`, `"value":["completed","cancelled"]`},
		{"not_in", `["open","failure"]`, `"value":["open","in_progress","cancelled"]`},
		{"eq", `"unsupported"`, ""},
	} {
		raw, ok := c.tableFilter("Task", []byte(`[{"field":"taskOutcome","op":"`+test.op+`","value":`+test.value+`}]`))
		op := "oneOf"
		if test.op == "ne" || test.op == "not_in" {
			op = "notOneOf"
		}
		if ok != (test.want != "") || ok && (!strings.Contains(string(raw), test.want) || !strings.Contains(string(raw), `"op":"`+op+`"`) || !strings.Contains(string(raw), `"field":"status"`)) {
			t.Errorf("%s %s: %v %s", test.op, test.value, ok, raw)
		}
	}
}

func TestLegacyPresentationFilterJoins(t *testing.T) {
	f := viewFilter{presentationBuilder: &presentationBuilder{cat: cardAnalyticsCatalog(t)}, object: "Order", allowLinks: true}
	var users []any
	for range 9 {
		users = append(users, map[string]any{"objectKey": "User", "recordId": records.NewID()})
	}
	// Membership and both references to manager.login share one join.
	ref := map[string]any{"field": "name", "op": "eq", "value": map[string]any{"$field": "manager.username"}}
	for _, op := range []string{"in", "not_in"} {
		filter := []any{map[string]any{"field": "manager", "op": op, "value": users}, ref, ref}
		if raw, ok := f.convert(filter); !ok || strings.Count(string(raw), `"op":"has"`) != len(users) {
			t.Errorf("%s accepted=%v filter=%s", op, ok, raw)
		}
	}
	repeated := []any{ref}
	for _, user := range users {
		repeated = append(repeated, map[string]any{"field": "manager", "op": "has", "value": user})
	}
	if raw, ok := f.convert(repeated); !ok || !f.valid(raw, true) {
		t.Fatal("single-link alternatives and projected login must share their join")
	}
	var members []any
	for range 9 {
		members = append(members, map[string]any{"field": "others", "op": "has", "value": map[string]any{
			"objectKey": "Client", "recordId": records.NewID(),
		}})
	}
	if _, ok := f.convert(members[:8]); !ok {
		t.Fatal("eight to-many checks should fit")
	}
	if _, ok := f.convert(members); ok {
		t.Fatal("nine to-many checks exceed the query limit")
	}
}

func TestLegacyPresentationEmptyLinks(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{
		"fields":{"owner":{"type":"relation"},"lines":{"type":"relation_many"},"parent":{"type":"parent"},"links":{"type":"parent_many"},"codes":{"type":"string_array"}},
		"relations":{"owner":{"targets":["User"]},"lines":{"targets":["Batch"]},"parent":{"targets":["Batch","User"]},"links":{"targets":["Batch","User"]}}
	}`)}})
	f := viewFilter{presentationBuilder: &presentationBuilder{cat: cat}, object: "Batch"}
	for field, key := range map[string]string{
		"owner": "owner", "lines": "lines", "parent": "parentParentType", "links": "linksParentTypes", "codes": "codes",
	} {
		for _, op := range []string{"is_null", "is_not_null"} {
			raw, ok := f.convert([]any{map[string]any{"field": field, "op": op}})
			if !ok || !strings.Contains(string(raw), `"field":"`+key+`","op":"isNull"`) ||
				strings.Contains(string(raw), `"op":"not"`) != (op == "is_not_null") {
				t.Errorf("%s %s: %v %s", field, op, ok, raw)
			}
		}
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
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_board_aggregate", "legacy_board_position", "legacy_view_color", "legacy_view_sort"}) {
		t.Fatal(err, result.Warnings)
	}
	if prefs := string(result.Preferences[0].Values["recordViews.Batch"]); !strings.Contains(prefs, `"createInOptions":["b"]`) {
		t.Fatal(prefs)
	}
}

func TestLegacyPresentationBoardPositions(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"stage":{"type":"enum","settings":{"options":["a","b"]}}}}`)}})
	id := records.NewID()
	sections := map[string][]byte{
		"entity:Batch":        []byte(`{"key":"Batch","ui":{"recordViews":{"kanban":{"enabled":true,"statusField":"stage"}}}}`),
		"records:Batch":       []byte(`{"` + id + `":{"values":{"stage":"a"}}}`),
		"instancePreferences": []byte(`{"records":{"Batch":{"sort":{"field":"name","direction":"desc"}}}}`),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Warnings) > 0 || !strings.Contains(string(result.Preferences[0].Values["recordViews.Batch"]), `"boardOrder":"manual"`) {
		t.Fatal(err, result)
	}
	sections["settings"] = []byte(`{"mp_kanban_position/1":{"object_id":"Batch","status_field_id":"Batch.stage","rank_value":100,"record_id":"` + id + `","column_key":"v:a"}}`)
	result, err = ConvertPresentation(cat, sections)
	if err != nil || len(result.Warnings) > 0 || len(result.BoardPositions) != 1 || result.BoardPositions[0] != (BoardPosition{"Batch", "stage", "v:a", id, 100}) {
		t.Fatal(err, result)
	}
	doc := string(result.Preferences[0].Values["recordViews.Batch"])
	if strings.Contains(doc, id) || !strings.Contains(doc, `"boardOrder":"manual"`) {
		t.Fatal(doc)
	}
	sections["records:Batch"] = []byte(`{"` + id + `":{"values":{"stage":"b"}}}`)
	result, err = ConvertPresentation(cat, sections)
	if err != nil || len(result.Warnings)+len(result.WarningDetails) != 0 || len(result.BoardPositions) != 0 {
		t.Fatal(err, result)
	}
}

func TestLegacyBoardPositionRequiresSingleEnum(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{
		"sent":{"type":"boolean"},
		"channels":{"type":"multi_enum","settings":{"options":["a","b"]}},
		"category":{"type":"enum","settings":{"options":["a","b"],"allowCustomOptions":true}},
		"stage":{"type":"enum","settings":{"options":["true","false"]}}
	}}`)}})
	b := presentationBuilder{cat: cat}
	id := records.NewID()
	for _, test := range []struct {
		field, column string
		value         any
		reason        string
	}{
		{"sent", "v:false", false, "unsupportedField"},
		{"sent", "u", nil, "unsupportedField"},
		{"channels", "v:a", []string{"a"}, "unsupportedField"},
		{"category", "v:a", "a", ""},
		{"stage", "v:false", false, "unknownOption"},
		{"stage", "v:false", "false", ""},
	} {
		data := map[string]any{"column_key": test.column, "record_id": id}
		rows := map[string]any{id: map[string]any{"values": map[string]any{test.field: test.value}}}
		got, reason := b.boardPosition("Batch", test.field, data, rows, 100, nil)
		if reason != test.reason || reason == "" && got.Column != test.column {
			t.Errorf("%+v: got %+v, %q", test, got, reason)
		}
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
	first, second := records.NewID(), records.NewID()
	sections := map[string][]byte{
		"layout:Batch:detail": []byte(`{"entity":"Batch","kind":"detail","formatVersion":5,
		"tabs":[{"id":"a","widgets":[{"kind":"relation","id":"rows","field":"lines","view":{"views":["table"],"columns":["name","starts","ends"],"widths":{"name":150,"ends":220},"filters":[{"field":"ends","op":"gt","value":{"$expr":"currentRecord.values.starts"}}]}}]}],
		"cardTabs":[{"id":"home","sectionIds":["a"]}]}`),
		"instancePreferences": []byte(`{"records":{"Batch":{"relatedTables":{"rows:Batch":{"columns":["name","starts","owner.username"],"columnOrder":["owner.username","starts"],"widths":{"name":180,"owner.username":250}}}}}}`),
		"preferences": entityJSON(map[string]any{"mp_user_preference/1": map[string]string{
			"user_id": first, "values_json": `{"records":{"Batch":{"relatedTables":{"rows:Batch":{"widths":{"name":999}}}}}}`,
		}, "mp_user_preference/2": map[string]string{
			"user_id": second, "values_json": `{"records":{"Batch":{"relatedTables":{"rows:Batch":{"columns":["ends","name","owner.username"],"columnOrder":["owner.username","ends"],"widths":{"owner.username":344}}}}}}`,
		}}),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Layouts) == 0 || len(result.Warnings) != 0 {
		t.Fatal(err, result.Warnings)
	}
	var preference string
	for _, layout := range result.Layouts {
		if strings.Contains(string(layout.Layout.Content), "999") || strings.Contains(string(layout.Layout.Content), "344") {
			t.Fatal("personal settings in shared layout")
		}
		table := relationGroups(t, layout, 1)[0].Settings["lines"].Tables["Batch"]
		key := table.Preference
		if !records.ValidID(key) || preference != "" && preference != key {
			t.Fatal("missing or inconsistent table preference identity", key)
		}
		preference = key
		if !slices.Equal(table.Columns, []string{"name", "starts", "ends"}) || table.Widths["name"] != 150 ||
			!slices.Equal(table.ExpandedColumns, []string{"owner.login", "starts", "name"}) ||
			table.ExpandedWidths["name"] != 180 || table.ExpandedWidths["owner.login"] != 250 || table.ExpandedWidths["ends"] != 220 ||
			!strings.Contains(string(table.Filter), `"value":{"field":"starts"}`) {
			t.Fatal(table)
		}
	}
	personal := map[string]tableColumns{}
	for _, prefs := range result.Preferences {
		raw := prefs.Values["relatedTable."+preference]
		if raw == nil {
			continue
		}
		var columns tableColumns
		if prefs.User == "" || json.Unmarshal(raw, &columns) != nil {
			t.Fatal(prefs)
		}
		personal[prefs.User] = columns
	}
	if len(personal) != 2 || personal[first].Columns != nil || personal[first].Widths["name"] != 999 ||
		!slices.Equal(personal[second].Columns, []string{"owner.login", "ends", "name"}) ||
		personal[second].Widths["owner.login"] != 344 || personal[second].Widths["name"] != 0 {
		t.Fatal(personal)
	}
	// No user choice can be applied to another widget, even on the same target.
	sections["preferences"] = entityJSON(map[string]any{"mp_user_preference/1": map[string]string{
		"user_id": first, "values_json": `{"records":{"Batch":{"relatedTables":{"other:Batch":{"widths":{"name":999}}}}}}`,
	}})
	result, err = ConvertPresentation(cat, sections)
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_relation_personal"}) {
		t.Fatal(err, result.WarningDetails)
	}
	for _, prefs := range result.Preferences {
		if prefs.Values["relatedTable."+preference] != nil {
			t.Fatal("unmatched preference changed a different table")
		}
	}
}

func TestLegacyPresentationExpandedTableImplicitColumns(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"lines":{"type":"relation_many"},"starts":{"type":"date"},"description":{"type":"rich_text"}},"relations":{"lines":{"targets":["Batch"]}}}`)}})
	for _, test := range []struct {
		settings, warningSetting string
		implicit                 bool
	}{
		{`"columnOrder":["starts"]`, "", true},
		{`"columnOrder":["starts","description"]`, "columnOrder", true},
		{`"columnOrder":["starts"],"columns":["description","starts"]`, "columns", false},
		{`"columnOrder":["starts"],"widths":{"description":230}`, "widths", true},
	} {
		sections := map[string][]byte{
			"layout:Batch:detail": []byte(`{"entity":"Batch","kind":"detail","formatVersion":5,
			"tabs":[{"id":"a","widgets":[{"kind":"relation","id":"rows","field":"lines","view":{"views":["table"]}}]}],
			"cardTabs":[{"id":"home","sectionIds":["a"]}]}`),
			"instancePreferences": []byte(`{"records":{"Batch":{"relatedTables":{"rows:Batch":{` + test.settings + `}}}}}`),
		}
		result, err := ConvertPresentation(cat, sections)
		var want []string
		if test.warningSetting != "" {
			want = []string{"legacy_placement_field"}
		}
		if err != nil || len(result.Layouts) != 2 || !slices.Equal(result.Warnings, want) {
			t.Errorf("%s: %v, %v", test.settings, err, result.Warnings)
			continue
		}
		for _, layout := range result.Layouts {
			table := relationGroups(t, layout, 1)[0].Settings["lines"].Tables["Batch"]
			if len(table.ExpandedColumns) == 0 || table.ExpandedColumns[0] != "starts" ||
				slices.Contains(table.ExpandedColumns, "name") != test.implicit || slices.Contains(table.ExpandedColumns, "description") || table.Columns != nil {
				t.Error(test.settings, table)
			}
			if test.warningSetting != "" {
				requireLayoutWarning(t, result, "legacy_placement_field", WarningLocation{Object: "Batch", Section: layout.Kind, Field: "description", Setting: test.warningSetting})
			}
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
		"preferences": entityJSON(map[string]any{"mp_filter_preset/1": map[string]any{"object_id": "Batch", "name": "Hidden", "shared": true, "id": id, "owner_id": records.NewID(), "conditions": repeat(7)}}),
		"instancePreferences": []byte(`{"dashboard":{"startTab":"main","tabs":[{"id":"main","title":"Home","widgets":[
			{"kind":"analytics","id":"bad","x":0,"y":0,"width":6,"height":3,"analytics":{"type":"records","objectKey":"Batch","presetId":"` + id + `","filters":` + repeat(7) + `}},
			{"kind":"analytics","id":"good","x":6,"y":0,"width":6,"height":3,"analytics":{"type":"metric","objectKey":"Batch","presetId":"` + id + `","filters":` + repeat(1) + `}},
			{"kind":"analytics","id":"fraction","x":0,"y":3,"width":6,"height":3,"analytics":{"type":"metric","objectKey":"Batch","filters":[{"field":"count","op":"gt","value":9007199254740991.1}]}}
		]}]}}`),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_dashboard_filter"}) || len(result.Views) != 1 || len(result.Preferences) != 1 {
		t.Fatal(err, result.Warnings)
	}
	data := string(result.Preferences[0].Values["dashboard"])
	if strings.Contains(data, `"bad"`) || strings.Contains(data, `"fraction"`) || !strings.Contains(data, `"good"`) || strings.Count(data, `"contains"`) != 8 {
		t.Fatal(data)
	}
}

func TestLegacyPresentationHiddenListFields(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"qty":{"type":"integer","settings":{"presentation":{"list":false}}},"active":{"type":"enum","settings":{"options":["yes","no"],"presentation":{"list":false}}}}}`)}})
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
		if err != nil || len(result.Views) != 1 || len(result.Warnings) != 0 ||
			!result.Views[0].Spec.SmartFilter || result.Views[0].Spec.ReplaceFilter == incremental {
			t.Fatal(incremental, err, result.Warnings, result.Views)
		}
	}
	owner, id := records.NewID(), records.NewID()
	result, err := ConvertPresentation(cat, map[string][]byte{
		"preferences": entityJSON(map[string]any{
			"mp_filter_preset/1": map[string]any{
				"object_id": "Task", "name": "Empty", "owner_id": owner, "id": id, "conditions": `[]`,
			},
			"mp_filter_favorite/1": map[string]any{"user_id": owner, "preset_id": id},
		}),
	})
	if err != nil || len(result.Views) != 0 || len(result.ViewFavorites) != 0 || !slices.Contains(result.Warnings, "legacy_filter_preset") {
		t.Fatal(err, result.Warnings, result.Views, result.ViewFavorites)
	}
}

func TestLegacyPresentationArithmetic(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"qty":{"type":"integer"},"other":{"type":"integer"},"parentBatch":{"type":"relation"},"amount":{"type":"currency","settings":{"currency":"RUB"}},"price":{"type":"currency","settings":{"currency":"USD"}},"blocked":{"type":"integer","settings":{"query":{"filter":false}}}},"relations":{"parentBatch":{"targets":["Batch"]}}}`)}})
	for _, test := range []struct {
		name, op, rhs, path string
		qty, other          any
		hidden              bool
		want                expressions.Truth
	}{
		{"bare reference missing", "eq", `"currentRecord.values.other"`, "other", nil, nil, false, expressions.False},
		{"constant", "eq", `"2 * 3"`, "", 6, nil, false, expressions.True},
		{"constant missing input", "ne", `"2 * 3"`, "", nil, nil, false, expressions.False},
		{"v2 constant", "eq", `{"version":2,"source":"{{ 2 * 3 }}"}`, "", 6, nil, false, expressions.True},
		{"bare reference present", "ne", `"currentRecord.values.other"`, "other", nil, 1, false, expressions.False},
		{"precedence", "eq", `"ref(\"currentRecord.values.other\") * 2 + 1"`, "other", 7, 3, false, expressions.True},
		{"grouping", "eq", `"(currentRecord.values.other + 1) * 2"`, "other", 7, 3, false, expressions.False},
		{"exact decimal", "gt", `"currentRecord.values.other * 1.5"`, "other", 5, 3, false, expressions.True},
		{"division", "eq", `"currentRecord.values.other / 3"`, "other", 2, 6, false, expressions.True},
		{"division rounded", "gt", `"currentRecord.values.other / 3 * 3"`, "other", 1, 1, false, expressions.True},
		{"division zero", "ne", `"5 / currentRecord.values.other"`, "other", 2, 0, false, expressions.False},
		{"division null", "eq", `"currentRecord.values.other / 2"`, "other", 0, nil, false, expressions.False},
		{"division null divisor", "ne", `"1 / currentRecord.values.other"`, "other", 1, nil, false, expressions.False},
		{"division nested", "eq", `"8 / (currentRecord.values.other / 2)"`, "other", 4, 4, false, expressions.True},
		{"division compound zero", "eq", `"1 + 8 / (currentRecord.values.other - 4)"`, "other", 1, 4, false, expressions.False},
		{"division constant zero", "ne", `"1 / 0"`, "", 2, nil, false, expressions.False},
		{"single quoted linked", "gte", `"abs(ref('currentRecord.values.parentBatch.other')) + 1"`, "parentBatch.other", 4, -3, false, expressions.True},
		{"legacy missing input", "ne", `"currentRecord.values.other * 2 + 1"`, "other", 9, nil, false, expressions.False},
		{"legacy null is not zero", "eq", `"currentRecord.values.other * 2 + 1"`, "other", 1, nil, false, expressions.False},
		{"hidden input", "ne", `"currentRecord.values.other + 1"`, "other", 9, 3, true, expressions.Unknown},
		{"null lhs", "ne", `"currentRecord.values.other + 1"`, "other", nil, 3, false, expressions.False},
		{"v2 missing input", "eq", `{"version":2,"source":"{{ currentRecord.values.other * 2 + 1 }}"}`, "other", 1, nil, false, expressions.True},
		{"v2 integer decimal", "eq", `{"version":2,"source":"currentRecord.values.other + 1.0"}`, "other", 4, 3, false, expressions.True},
		{"v2 abs preserves null", "eq", `{"version":2,"source":"abs(currentRecord.values.other)"}`, "other", 0, nil, false, expressions.False},
		{"v2 abs inside product", "eq", `{"version":2,"source":"abs(currentRecord.values.other) * 2"}`, "other", 0, nil, false, expressions.True},
		{"v2 unary plus", "eq", `{"version":2,"source":"+currentRecord.values.other"}`, "other", 0, nil, false, expressions.True},
		{"v2 exact negative", "eq", `{"version":2,"source":"-currentRecord.values.other + 1"}`, "other", -2, 3, false, expressions.True},
	} {
		t.Run(test.name, func(t *testing.T) {
			raw := `[{"field":"qty","op":"` + test.op + `","value":{"$expr":` + test.rhs + `}}]`
			c := cardBuilder{presentationBuilder: &presentationBuilder{cat: cat}}
			filter, ok := c.tableFilter("Batch", []byte(raw))
			if !ok || len(filter) == 0 {
				t.Fatal("filter skipped", raw)
			}
			n, err := expressions.Parse(filter, "")
			if err != nil {
				t.Fatal(err, string(filter))
			}
			got, err := expressions.Evaluate(n, func(path string) (expressions.Value, error) {
				switch path {
				case "qty":
					return expressions.Value{Kind: "integer", Data: test.qty}, nil
				case test.path:
					return expressions.Value{Kind: "integer", Data: test.other, Inaccessible: test.hidden}, nil
				default:
					t.Fatal("unexpected input", path)
				}
				return expressions.Value{}, nil
			})
			if err != nil || got != test.want {
				t.Fatal(got, err, string(filter))
			}
		})
	}
	for _, rhs := range []string{
		`"currentRecord.values.name + 1"`, `"currentRecord.values.missing * 2"`,
		`"currentRecord.values.blocked + 2"`, `{"version":2,"source":"currentRecord.values.other / 3"}`,
		`"ref('trigger.values.other') + 1"`, `"2; return currentRecord.values.other"`,
		`"ref('1') + currentRecord.values.other"`,
		`"currentRecord.values.amount - currentRecord.values.price"`,
		`{"version":2,"source":"currentRecord.values.amount * 2"}`,
		`{"version":2,"source":"currentRecord.values.other + 9223372036854775808"}`,
		`{"version":2,"source":"currentRecord.values.other + 1.01"}`,
		`{"version":9,"source":"currentRecord.values.other + 2"}`,
	} {
		raw := `[{"field":"qty","op":"eq","value":7},{"field":"qty","op":"eq","value":{"$expr":` + rhs + `}}]`
		c := cardBuilder{presentationBuilder: &presentationBuilder{cat: cat}}
		if filter, ok := c.tableFilter("Batch", []byte(raw)); ok || len(filter) != 0 {
			t.Fatal("partially accepted", raw, string(filter))
		}
	}
}

func TestLegacyPresentationFieldNulls(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"parentBatch":{"type":"relation"}},"relations":{"parentBatch":{"targets":["Batch"]}}}`)}})
	for _, test := range []struct {
		op          string
		left, right any
		want        expressions.Truth
	}{
		{"eq", nil, nil, expressions.False},
		{"ne", "A", nil, expressions.False},
		{"ne", nil, "B", expressions.False},
		{"ne", "A", "B", expressions.True},
		{"not_contains", "A", nil, expressions.False},
		{"not_starts_with", nil, "B", expressions.False},
		{"ends_with", "ABC", "bc", expressions.True},
		{"not_ends_with", "ABC", "A", expressions.True},
	} {
		condition := `[{"field":"name","op":"` + test.op + `","value":{"$field":"parentBatch.name"}}]`
		c := cardBuilder{presentationBuilder: &presentationBuilder{cat: cat}}
		filter, ok := c.tableFilter("Batch", []byte(condition))
		n, err := expressions.Parse(filter, "")
		if !ok || err != nil {
			t.Fatal("filter skipped", condition, err)
		}
		got, err := expressions.Evaluate(n, func(path string) (expressions.Value, error) {
			if path == "name" {
				return expressions.Value{Kind: "text", Data: test.left}, nil
			}
			if path != "parentBatch.name" {
				t.Fatal("unexpected input", path)
			}
			return expressions.Value{Kind: "text", Data: test.right}, nil
		})
		if err != nil || got != test.want {
			t.Errorf("%s: %v vs %v = %v, want %v (%v): %s", test.op, test.left, test.right, got, test.want, err, filter)
		}
	}
}

func TestLegacyPresentationNegativeFilters(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"options":{"type":"string_array"}}}`)}})
	for _, test := range []struct {
		op, value string
		name      any
		options   []any
		want      expressions.Truth
	}{
		{"ne", `"B"`, nil, nil, expressions.False},
		{"ne", `"B"`, "A", nil, expressions.True},
		{"not_contains", `"B"`, nil, nil, expressions.False},
		{"not_contains", `"B"`, "ABC", nil, expressions.False},
		{"not_starts_with", `"B"`, nil, nil, expressions.False},
		{"not_starts_with", `"B"`, "ABC", nil, expressions.True},
		{"not_in", `["B"]`, nil, nil, expressions.False},
		{"not_in", `["B"]`, "A", nil, expressions.True},
		{"not_in", `[]`, nil, nil, expressions.True},
		{"not_in", `{"$field":"options"}`, nil, []any{"B"}, expressions.False},
		{"not_in", `{"$field":"options"}`, nil, []any{}, expressions.True},
		{"not_in", `{"$field":"options"}`, "A", []any{"B"}, expressions.True},
		{"not_in", `{"$field":"options"}`, "A", []any{"B", nil}, expressions.False},
		{"is_not_null", `null`, "A", nil, expressions.True},
		{"is_not_null", `null`, nil, nil, expressions.False},
	} {
		raw := `[{"field":"name","op":"` + test.op + `","value":` + test.value + `}]`
		c := cardBuilder{presentationBuilder: &presentationBuilder{cat: cat}}
		filter, ok := c.tableFilter("Batch", []byte(raw))
		n, err := expressions.Parse(filter, "")
		if !ok || err != nil || n == nil {
			t.Errorf("filter skipped %s: %v", raw, err)
			continue
		}
		got, err := expressions.Evaluate(n, func(path string) (expressions.Value, error) {
			switch path {
			case "name":
				return expressions.Value{Kind: "text", Data: test.name}, nil
			case "options":
				return expressions.Value{Kind: "text[]", Data: test.options}, nil
			}
			t.Fatal("unexpected input", path)
			return expressions.Value{}, nil
		})
		if err != nil || got != test.want {
			t.Errorf("%s name=%v options=%v got %v, want %v (%v): %s", raw, test.name, test.options, got, test.want, err, filter)
		}
	}
}
