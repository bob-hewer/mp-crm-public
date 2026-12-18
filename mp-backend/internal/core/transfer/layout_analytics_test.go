package transfer

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func cardAnalyticsCatalog(t *testing.T) *metadata.Catalog {
	t.Helper()
	return entityCatalog(t, fstest.MapFS{
		"definition/objects/Client.json": {Data: []byte(`{"fields":{"orders":{"type":"relation_many"}},"relations":{"orders":{"targets":["Order"],"inverseOf":"buyer"}}}`)},
		"definition/objects/Order.json": {Data: []byte(`{"fields":{"qty":{"type":"integer"},"active":{"type":"boolean"},
			"buyer":{"type":"relation"},"others":{"type":"relation_many"},"parent":{"type":"parent"},"manager":{"type":"relation"},"hidden":{"type":"relation","settings":{"query":{"filter":false}}}},
			"relations":{"buyer":{"targets":["Client"]},"others":{"targets":["Client"]},"parent":{"targets":["Client","User"]},"manager":{"targets":["User"]},"hidden":{"targets":["Client"]}}}`)},
	})
}

func TestLegacyCardAnalytics(t *testing.T) {
	cat := cardAnalyticsCatalog(t)
	preset, owner := records.NewID(), records.NewID()
	sections := map[string][]byte{
		"layout:Client:detail": []byte(`{"entity":"Client","kind":"detail","formatVersion":5,
		"tabs":[{"id":"info","widgets":[
			{"kind":"analytics","title":"Total","id":"total","hideTitle":true,"analytics":{"type":"metric","objectKey":"Order","alignment":"right","textColor":"#fFaA11","aggregate":"sum","field":"qty","relationField":"buyer","presetId":"` + preset + `","filters":[{"field":"qty","op":"gt","value":2}]}},
			{"kind":"analytics","id":"rows","analytics":{"type":"records","objectKey":"Order","relationField":"others"}},
			{"kind":"analytics","id":"chart","analytics":{"type":"chart","objectKey":"Order","groupBy":"active","relationField":"parent"}},
			{"kind":"analytics","id":"changes","analytics":{"type":"activity","objectKey":"Client"}}
		]}],"cardTabs":[{"id":"first","sectionIds":["info"]}]}`),
		"layout:Order:detail": []byte(`{"entity":"Order","kind":"detail","formatVersion":5,
		"tabs":[{"id":"info","widgets":[{"kind":"analytics","id":"client","analytics":{"type":"metric","objectKey":"Client","relationField":"orders"}}]}],
		"cardTabs":[{"id":"first","sectionIds":["info"]}]}`),
		"layout:Order:list": []byte(`{"entity":"Order","kind":"list","formatVersion":3,"blocks":[{"rows":[{"columns":[{"fields":["qty","name"]}]}]}]}`),
		"preferences": entityJSON(map[string]any{"mp_filter_preset/1": map[string]any{"object_id": "Order", "shared": true, "name": "Active", "owner_id": owner, "id": preset,
			"conditions": `[{"field":"active","op":"eq","value":true}]`}}),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Warnings) != 0 || len(result.Layouts) != 4 {
		t.Fatal(err, result.Warnings, len(result.Layouts))
	}
	for _, layout := range result.Layouts {
		var tabs []cardTab
		if len(layout.Layout.Fields) != 0 || json.Unmarshal(layout.Layout.Content, &tabs) != nil || len(tabs) != 1 ||
			strings.Contains(string(layout.Layout.Content), preset) || strings.Contains(string(layout.Layout.Content), owner) {
			t.Fatal(string(layout.Layout.Content))
		}
		groups := tabs[0].Groups
		if layout.Object == "Client" {
			if len(groups) != 4 || groups[3].Widget != "history" || groups[3].Analytics != nil {
				t.Fatal(groups)
			}
			groups = groups[:3]
		} else if len(groups) != 1 {
			t.Fatal(groups)
		}
		for _, group := range groups {
			w := group.Analytics
			if group.Widget != "analytics" || len(group.Rows) != 0 || w["x"] != nil || w["y"] != nil || w["w"] != nil || w["h"] != nil {
				t.Fatal(group)
			}
			var scope string
			switch w["id"] {
			case "total":
				scope = "buyer"
				if w["title"] != "Total" || !group.HideTitle || w["kind"] != "metric" || w["op"] != "sum" || w["field"] != "qty" ||
					w["alignment"] != "right" || w["textColor"] != "#fFaA11" || w["hideTitle"] != nil ||
					string(entityJSON(w["filter"])) != `{"args":[{"field":"qty","op":"gt","value":2},{"field":"active","op":"eq","value":true}],"op":"and"}` {
					t.Fatal(group)
				}
			case "rows":
				scope = "others"
				if w["kind"] != "table" || string(entityJSON(w["fields"])) != `["qty","name"]` {
					t.Fatal(group)
				}
			case "chart":
				scope = "parent:Client"
				if w["kind"] != "horizontal" || w["group"] != "active" {
					t.Fatal(group)
				}
			case "client":
				scope = "orders"
			default:
				t.Fatal(w)
			}
			if w["relationField"] != scope {
				t.Fatal(w, scope)
			}
			// Bind the browser's final condition with the current record ID.
			// The ID is never part of a shared layout.
			var conditions []json.RawMessage
			if w["filter"] != nil {
				conditions = append(conditions, entityJSON(w["filter"]))
			}
			conditions = append(conditions, entityJSON(map[string]string{"field": scope, "op": "has", "value": records.NewID()}))
			if _, err := expressions.BindPredicate(cat, stringValue(w, "object"), "", conditions); err != nil {
				t.Fatal(err, w)
			}
		}
	}
}

func TestLegacyCardAnalyticsRejectsChangedSelection(t *testing.T) {
	cat := cardAnalyticsCatalog(t)
	owner, private, linked := records.NewID(), records.NewID(), records.NewID()
	// Each half binds, as does their conjunction (63 nodes). Adding the
	// current card's relation would exceed the predicate limit.
	const term = `{"field":"name","op":"not_contains","value":"x"}`
	half := "[" + strings.Repeat(term+",", 5) + term + "]"
	// Each to-many predicate needs its own subquery. A repeated single
	// link would share one authorized join and stay within the budget.
	const membership = `{"field":"others","op":"is_null"}`
	full := "[" + strings.Repeat(membership+",", 7) + membership + "]"
	large := records.NewID()
	source := map[string][]byte{
		"preferences": entityJSON(map[string]any{
			"mp_filter_preset/1": map[string]any{"object_id": "Order", "shared": false, "id": private, "name": "Private", "owner_id": owner, "conditions": `[{"field":"qty","op":"gt","value":7}]`},
			"mp_filter_preset/2": map[string]any{"object_id": "Order", "shared": true, "id": linked, "name": "Manager", "owner_id": owner, "conditions": `[{"field":"manager","op":"has","value":{"objectKey":"User","recordId":"` + owner + `"}}]`},
			"mp_filter_preset/3": map[string]any{"object_id": "Order", "shared": true, "id": large, "name": "Large", "owner_id": owner, "conditions": half},
		}),
	}
	for _, test := range []struct{ config, warning string }{
		{`"objectKey":"Client","relationField":"missing"`, "legacy_layout_analytics_scope"},
		{`"objectKey":"Order","relationField":"orders"`, "legacy_layout_analytics_scope"},
		{`"objectKey":"Order","relationField":"manager"`, "legacy_layout_analytics_scope"},
		{`"objectKey":"Order","relationField":"hidden"`, "legacy_layout_analytics_scope"},
		{`"objectKey":"Order","relationField":"qty"`, "legacy_layout_analytics_scope"},
		{`"objectKey":"Order","relationField":"buyer","aggregate":"sum","field":"active"`, "legacy_layout_analytics"},
		{`"objectKey":"Order","relationField":"buyer","pipelineMetric":{"operation":"transition_count"}`, "legacy_layout_analytics"},
		{`"objectKey":"Order","relationField":"buyer","presetId":"` + private + `"`, "legacy_layout_analytics_filter"},
		{`"objectKey":"Order","relationField":"buyer","presetId":"` + linked + `"`, "legacy_layout_analytics_filter"},
		{`"objectKey":"Order","relationField":"buyer","presetId":"` + large + `","filters":` + half, "legacy_layout_analytics_filter"},
		{`"objectKey":"Order","relationField":"buyer","filters":` + full, "legacy_layout_analytics_filter"},
		{`"objectKey":"Order","relationField":"buyer","filters":[{"field":"qty","op":"gt","value":9007199254740991.1}]`, "legacy_layout_analytics_filter"},
		{`"objectKey":"Order","relationField":"buyer","filters":[{"field":"manager","op":"has","value":{"objectKey":"User","recordId":"` + owner + `"}}]`, "legacy_layout_analytics_filter"},
	} {
		source["layout:Client:detail"] = []byte(`{"entity":"Client","kind":"detail","formatVersion":5,"tabs":[{"id":"info","widgets":[
			{"kind":"field","field":"name"},{"kind":"analytics","id":"test","analytics":{"type":"metric",` + test.config + `}}]}],"cardTabs":[{"id":"first","sectionIds":["info"]}]}`)
		result, err := ConvertPresentation(cat, source)
		if err != nil || len(result.Layouts) != 2 || !slices.Equal(result.Warnings, []string{test.warning}) {
			t.Fatal(test.config, err, result.Warnings)
		}
		for _, layout := range result.Layouts {
			if strings.Contains(string(layout.Layout.Content), `"analytics"`) {
				t.Fatal(string(layout.Layout.Content))
			}
		}
	}
}

func TestLegacyCardAnalyticsPlanningResourceScope(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	card := cardBuilder{object: "ResourceSection", source: "ResourceSection", presentationBuilder: &presentationBuilder{cat: cat}}
	for object, op := range map[string]string{"Performer": "eq", "PlanningResource": "ne"} {
		raw := json.RawMessage(`{"objectKey":"` + object + `","relationField":"section","type":"metric","filters":[{"field":"name","op":"eq","value":"Team"}]}`)
		group, warning := card.analyticsGroup(oldWidget{ID: "resources", Analytics: raw})
		filter, _ := group.Analytics["filter"].(json.RawMessage)
		if warning != "" || group.Analytics["relationField"] != "section" || !strings.Contains(string(filter), `"field":"kind","op":"`+op+`","value":"person"`) || !strings.Contains(string(filter), `"value":"Team"`) {
			t.Fatal(object, warning, group, string(filter))
		}
	}
}

func TestLegacyCardAnalyticsAmbiguousLinks(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	card := cardBuilder{object: "User", source: "User", presentationBuilder: &presentationBuilder{cat: cat}}
	group, warning := card.analyticsGroup(oldWidget{ID: "lists", Analytics: json.RawMessage(`{"objectKey":"TaskList","relationField":"owner","type":"metric"}`)})
	if warning != "" || group.Analytics["relationField"] != "owner" {
		t.Fatal(group, warning)
	}
	for _, test := range []struct{ source, config string }{
		{"ResourceSection", `{"objectKey":"Performer","relationField":"contact","type":"metric"}`},
		{"User", `{"objectKey":"User","relationField":"createdBy","type":"activity"}`},
	} {
		card.object = test.source
		if group, warning := card.analyticsGroup(oldWidget{ID: "ambiguous", Analytics: json.RawMessage(test.config)}); warning != "legacy_layout_analytics_scope" || group.Widget != "" {
			t.Fatal(test.config, warning, group)
		}
	}
}

func TestLegacyDashboardIsIndependentOfCardScope(t *testing.T) {
	cat := cardAnalyticsCatalog(t)
	source := map[string][]byte{
		"instancePreferences": []byte(`{"dashboard":{"startTab":"main","tabs":[{"title":"Main","id":"main","widgets":[
			{"kind":"analytics","id":"home","x":0,"y":0,"width":6,"height":3,"analytics":{"type":"metric","objectKey":"Order","relationField":"manager"}}
		]}]}}`),
		"layout:Client:detail": []byte(`{"entity":"Client","kind":"detail","formatVersion":5,"tabs":[{"id":"info","widgets":[
			{"kind":"field","field":"name"},{"kind":"analytics","id":"test","analytics":{"type":"metric","objectKey":"Order"}}]}],"cardTabs":[{"id":"first","sectionIds":["info"]}]}`),
	}
	result, err := ConvertPresentation(cat, source)
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_layout_analytics_scope"}) || len(result.Preferences) != 1 {
		t.Fatal(err, result.Warnings)
	}
	withCard := string(result.Preferences[0].Values["dashboard"])
	source["layout:Client:detail"] = []byte(strings.ReplaceAll(string(source["layout:Client:detail"]), `"objectKey":"Order"`, `"objectKey":"Client","filters":[{"field":"name","op":"eq","value":"Selected"}]`))
	result, err = ConvertPresentation(cat, source)
	if err != nil || len(result.Warnings) != 0 || len(result.Layouts) == 0 {
		t.Fatal(err, result.Warnings)
	}
	for _, l := range result.Layouts {
		content := string(l.Layout.Content)
		if !strings.Contains(content, `"currentRecord":true`) || !strings.Contains(content, `"value":"Selected"`) || strings.Contains(content, `"recordId"`) {
			t.Fatal(content)
		}
	}
	delete(source, "layout:Client:detail")
	result, err = ConvertPresentation(cat, source)
	if err != nil || len(result.Warnings) != 0 || len(result.Preferences) != 1 || string(result.Preferences[0].Values["dashboard"]) != withCard ||
		!strings.Contains(withCard, `"id":"home"`) || !strings.Contains(withCard, `"w":6`) || strings.Contains(withCard, `"relationField"`) || strings.Contains(withCard, `"filter"`) {
		t.Fatal(err, result.Warnings, withCard)
	}
}
