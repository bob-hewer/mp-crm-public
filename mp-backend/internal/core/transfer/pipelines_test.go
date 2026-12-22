package transfer

import (
	"bytes"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
)

func pipelineSections() map[string][]byte {
	return map[string][]byte{
		"entity:Deal": []byte(`{"formatVersion":2,"key":"Deal","titleField":"name","fields":{
 "name":{"type":"short_text","required":true},
 "status":{"type":"enum","storage":"column","required":true,"defaultValue":"new","editability":"editable","config":{"pipelineRole":"status","pipelinePolicyRevision":"1","allowCustomOptions":false,"optionSource":{"kind":"catalog","catalogId":"11111111-1234-4123-a123-123456789012"}}},
 "pipeline":{"type":"short_text","defaultValue":"11111111-1234-4123-a123-123456789013","config":{"pipelineRole":"model"}},
 "stageEnteredAt":{"type":"datetime","config":{"pipelineRole":"enteredAt"}},
 "stageDuration":{"type":"duration","storage":"virtual","config":{"pipelineRole":"duration"}}}}`),
		"catalogs": []byte(`[{"id":"11111111-1234-4123-a123-123456789012","active":true,"key":"stages","label":"Stages","owner":{"kind":"pipeline","objectKey":"Deal","statusField":"status"},"items":[
 {"key":"new","label":"New"},{"key":"won","label":"Won"},{"key":"lost","label":"Lost"}]}]`),
		"pipeline:Deal": []byte(`{"objectKey":"Deal","configuration":{"pipelines":[{"id":"11111111-1234-4123-a123-123456789013","name":"Sale","key":"sale","isDefault":true,"stages":[
 {"id":"11111111-1234-4123-a123-123456789014","key":"new","label":"New","role":"start","exitRequiredFields":["name"]},
 {"id":"11111111-1234-4123-a123-123456789015","key":"won","label":"Won","role":"success"},
 {"id":"11111111-1234-4123-a123-123456789016","key":"lost","label":"Lost","role":"failure"}],
 "transitions":[
 {"id":"11111111-1234-4123-a123-123456789017","fromStageId":"11111111-1234-4123-a123-123456789014","toStageId":"11111111-1234-4123-a123-123456789015","workflowIds":["11111111-1234-4123-a123-123456789020"]},
 {"id":"11111111-1234-4123-a123-123456789018","fromStageId":"11111111-1234-4123-a123-123456789014","toStageId":"11111111-1234-4123-a123-123456789016"}]}]}}`),
	}
}

func publishPipelinePresentation(t *testing.T, source map[string][]byte) *metadata.Catalog {
	t.Helper()
	definitions := maps.Clone(source)
	if err := preparePipelines(definitions); err != nil {
		t.Fatal(err)
	}
	files := fstest.MapFS{}
	old := entityCatalog(t, files)
	changes, err := ConvertEntities(old, definitions)
	if err != nil {
		t.Fatal(err)
	}
	return publishLegacyCaptions(t, old, files, changes, source)
}

func TestLegacyPipelineCaptions(t *testing.T) {
	sections := pipelineSections()
	sections["translations"] = []byte(`{
		"ru":{"entities":{"Deal":{"fields":{"status":"Этап сделки","pipeline":"Пайплайн","stageEnteredAt":"Дата входа на стадию","stageDuration":"Время на стадии"}}}},
		"en":{"entities":{"Deal":{"fields":{"status":"Deal stage","pipeline":"Pipeline","stageEnteredAt":"Stage entry time","stageDuration":"Time in stage"}}}}
	}`)
	cat := publishPipelinePresentation(t, sections)
	messages := cat.Translations("Deal")
	if messages["ru"].Fields["status"] != "Этап сделки" || messages["en"].Fields["status"] != "Deal stage" {
		t.Fatal(messages)
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Warnings) != 0 {
		t.Fatal(err, result.WarningDetails)
	}
	sections["translations"] = []byte(`{
		"ru":{"entities":{"Deal":{"fields":{"pipeline":"Воронка продаж","stageEnteredAt":"Дата входа на стадию","removed":"Забытое поле"}}}},
		"en":{"entities":{"Deal":{"fields":{"stageDuration":"Time in Stage"}}}}
	}`)
	result, err = ConvertPresentation(cat, sections)
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_pipeline_presentation", "legacy_ui_translation"}) ||
		result.WarningDetails[0].Count != 2 || result.WarningDetails[1].Count != 1 {
		t.Fatal(err, result.WarningDetails)
	}
	requireLayoutWarning(t, result, "legacy_pipeline_presentation", WarningLocation{Object: "Deal", Field: "pipeline", Section: "translations", Setting: "ru"})
	requireLayoutWarning(t, result, "legacy_pipeline_presentation", WarningLocation{Object: "Deal", Field: "stageDuration", Section: "translations", Setting: "en"})
	requireLayoutWarning(t, result, "legacy_ui_translation", WarningLocation{Object: "Deal", Field: "removed", Section: "translations", Setting: "ru"})
}

func TestLegacyPipelineCardPlacementsUseStageStrip(t *testing.T) {
	sections := pipelineSections()
	cat := publishPipelinePresentation(t, sections)
	for _, kind := range []string{"compact", "detail", "create"} {
		sections["layout:Deal:"+kind] = []byte(`{"entity":"Deal","kind":"` + kind + `","formatVersion":3,
			"fields":["pipeline","stageEnteredAt","stageDuration"]}`)
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Warnings) != 0 || len(result.Layouts) != 3 {
		t.Fatal(err, result.WarningDetails, result.Layouts)
	}
	for _, entry := range result.Layouts {
		if entry.Layout.Fields == nil || len(entry.Layout.Fields) != 0 {
			t.Fatal(entry)
		}
	}
}

func TestLegacyPipelinePlacementsFollowConfiguredRoles(t *testing.T) {
	sections := pipelineSections()
	sections["pipeline:Deal"] = bytes.Replace(sections["pipeline:Deal"], []byte(`"configuration":{`),
		[]byte(`"configuration":{"pipelineField":"flow","enteredAtField":"since","durationField":"elapsed",`), 1)
	sections["entity:Deal"] = []byte(strings.NewReplacer(
		`"pipeline":`, `"flow":`, `"stageEnteredAt":`, `"since":`, `"stageDuration":`, `"stageDuration":{"type":"short_text"},"elapsed":`,
	).Replace(string(sections["entity:Deal"])))
	sections["translations"] = []byte(`{"en":{"entities":{"Deal":{"fields":{"flow":"Pipeline","elapsed":"Time in stage","stageDuration":"Custom duration"}}}}}`)
	cat := publishPipelinePresentation(t, sections)
	sections["layout:Deal:list"] = []byte(`{"entity":"Deal","kind":"list","formatVersion":3,
		"blocks":[{"rows":[{"columns":[{"fields":["name","status","flow","stageDuration"]}]}]}]}`)
	sections["layout:Deal:detail"] = []byte(`{"entity":"Deal","kind":"detail","formatVersion":3,"fields":["name","since","stageDuration","status"]}`)
	sections["layout:Deal:create"] = []byte(`{"entity":"Deal","kind":"create","formatVersion":3,"fields":["elapsed"]}`)
	sections["layout:Deal:mobile_detail"] = []byte(`{"entity":"Deal","kind":"mobile_detail","formatVersion":3,"fields":["stageDuration","status","flow"]}`)
	result, err := ConvertPresentation(cat, sections)
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_pipeline_presentation"}) || result.WarningDetails[0].Count != 1 ||
		len(result.Layouts) != 2 || len(result.Preferences) != 1 {
		t.Fatal(err, result.WarningDetails, len(result.Layouts))
	}
	requireLayoutWarning(t, result, "legacy_pipeline_presentation", WarningLocation{Object: "Deal", Field: "flow", Section: "list", Setting: "columns"})
	if cat.Translations("Deal")["en"].Fields["stageDuration"] != "Custom duration" ||
		result.Layouts[0].Layout.Fields == nil || len(result.Layouts[0].Layout.Fields) != 0 ||
		!slices.Equal(result.Layouts[1].Layout.Fields, []string{"stageDuration", "status"}) {
		t.Fatal(result.Layouts)
	}
	var view struct {
		Tabs map[string]struct{ Columns []records.ViewColumn }
	}
	if err := json.Unmarshal(result.Preferences[0].Values["recordViews.Deal"], &view); err != nil ||
		!slices.Equal(view.Tabs["table"].Columns, []records.ViewColumn{{Field: "name"}, {Field: "status"}, {Field: "stageDuration"}}) {
		t.Fatal(err, view)
	}
}

func TestLegacyPipelineRebindsGraphAndOwnedCatalog(t *testing.T) {
	original := pipelineSections()
	for _, section := range []string{"catalogs", "pipeline:Deal"} {
		original[section] = bytes.Replace(original[section], []byte(`"key":"new","label":"New"`),
			[]byte(`"key":"new","label":"New","color":"#19355A"`), 1)
	}
	sections := maps.Clone(original)
	if err := preparePipelines(sections); err != nil {
		t.Fatal(err)
	}
	files := fstest.MapFS{}
	c := publishEntities(t, entityCatalog(t, files), files, sections)
	models, err := pipelines.Compile(c, c.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	m := models["Deal"]
	want := records.WorkflowBinding{Key: workflowKey("11111111-1234-4123-a123-123456789020"), Phase: "after"}
	if m == nil || m.Start != "new" || len(m.Stages) != 3 || len(m.Transitions) != 4 ||
		m.Transitions[0].Required[0] != "name" || !slices.Equal(m.Transitions[0].Automations, []records.WorkflowBinding{want}) {
		t.Fatalf("invalid model: %+v", m)
	}
	runtime, err := pipelines.CompileFor(c, c.Definitions(), records.DefaultKanban())
	if err != nil || len(runtime["Deal"].Transitions[0].Required) != 0 {
		t.Fatal("legacy exit became a permanent route requirement", err)
	}
	if m.Key != "sale" || m.Label != "Sale" || m.Selector != "" || m.Select("") != m || m.VisitKey(m.Key) != "" {
		t.Fatal("single pipeline identity or historical visit binding changed")
	}
	if _, _, ok := c.RecordField("Deal", "stageEnteredAt"); ok {
		t.Fatal("generated entry column leaked")
	}
	status, _, ok := c.RecordField("Deal", "status")
	var options []struct{ Key, Color string }
	if !ok || json.Unmarshal(status.Settings["options"], &options) != nil || len(options) != 3 ||
		options[0].Key != "new" || options[0].Color != "#19355A" {
		t.Fatal("the shared stage color was lost from the record field", options)
	}
	for section, change := range map[string][2]string{
		"entity:Deal":   {"enteredAt", "unmanaged"},
		"catalogs":      {`"objectKey":"Deal"`, `"objectKey":"Other"`},
		"pipeline:Deal": {`"role":"success"`, `"role":"failure"`},
	} {
		invalid := maps.Clone(original)
		invalid[section] = bytes.Replace(invalid[section], []byte(change[0]), []byte(change[1]), 1)
		var field *records.FieldError
		if err := preparePipelines(invalid); !errors.As(err, &field) || field.Code != "legacy_pipeline" {
			t.Fatalf("did not reject %s: %v", section, err)
		}
	}
}

func TestLegacySinglePipelineIdentityFallbacks(t *testing.T) {
	for _, tc := range []struct {
		description, identity, key, label string
	}{
		{"missing identity", "", "main", ""},
		{"invalid key", `"key":"old key","name":"  Продажи  ",`, "main", "Продажи"},
		{"blank name", `"key":"sale","name":"  ",`, "sale", ""},
		{"long name", `"key":"sale","name":"` + strings.Repeat("я", 121) + `",`, "sale", ""},
	} {
		t.Run(tc.description, func(t *testing.T) {
			sections := pipelineSections()
			sections["pipeline:Deal"] = bytes.Replace(sections["pipeline:Deal"], []byte(`"name":"Sale","key":"sale",`), []byte(tc.identity), 1)
			c := publishPipelinePresentation(t, sections)
			models, err := pipelines.Compile(c, c.Definitions())
			if err != nil {
				t.Fatal(err)
			}
			if m := models["Deal"]; m == nil || m.Key != tc.key || m.Label != tc.label || m.Selector != "" {
				t.Fatal("single pipeline key and name should fall back independently")
			}
		})
	}
}

func TestLegacyPipelineRelatedColumns(t *testing.T) {
	sections := pipelineSections()
	sections["entity:Deal"] = bytes.Replace(sections["entity:Deal"], []byte(`"fields":{`), []byte(`
		"relations":{"links":{"kind":"many_to_many","sourceField":"links","target":"Deal"},
			"parent":{"kind":"many_to_one","sourceField":"parent","target":"Deal"}},
		"fields":{"links":{"type":"relation_many"},"parent":{"type":"relation"},`), 1)
	cat := publishPipelinePresentation(t, sections)
	sections["layout:Deal:detail"] = []byte(`{"entity":"Deal","kind":"detail","formatVersion":5,
		"tabs":[{"id":"related","widgets":[{"kind":"relation","id":"rows","field":"links","view":{
			"views":["table"],"columns":["status","stageDuration","parent.stageEnteredAt","missing"],"widths":{"pipeline":120}
		}}]}],"cardTabs":[{"id":"home","sectionIds":["related"]}]}`)
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Layouts) != 2 || !slices.Equal(result.Warnings, []string{"legacy_pipeline_presentation", "legacy_placement_field"}) ||
		result.WarningDetails[0].Count != 6 || result.WarningDetails[1].Count != 2 {
		t.Fatal(err, result.WarningDetails)
	}
	requireLayoutWarning(t, result, "legacy_pipeline_presentation", WarningLocation{Object: "Deal", Field: "parent.stageEnteredAt", Section: "compact", Setting: "columns"})
	requireLayoutWarning(t, result, "legacy_pipeline_presentation", WarningLocation{Object: "Deal", Field: "pipeline", Section: "compact", Setting: "widths"})
	for _, layout := range result.Layouts {
		table := relationGroups(t, layout, 1)[0].Settings["links"].Tables["Deal"]
		if !slices.Equal(table.Columns, []string{"status"}) || len(table.Widths) != 0 {
			t.Fatal(table)
		}
	}
}

func TestLegacyPipelinePreservesIntervals(t *testing.T) {
	sections := pipelineSections()
	const id = "11111111-1234-4123-a123-123456789019"
	const model = "11111111-1234-4123-a123-123456789013"
	values := map[string]any{"record_id": id, "status": "won", "pipeline": model, "stageEnteredAt": "2026-02-01T04:05:06+03:00"}
	sections["records:Deal"] = entityJSON(map[string]any{id: map[string]any{"values": values, "identity": map[string]string{"id": id}}})
	if err := PipelineValues("Deal", sections, values); err != nil || len(values) != 2 || values["status"] != "won" {
		t.Fatal(values, err)
	}
	if err := PipelineValues("Deal", sections, values); err == nil {
		t.Fatal("accepted missing pipeline identity")
	}
	visits, err := PipelineVisits(sections)
	if err != nil || len(visits) != 1 || visits[0].Exited != nil {
		t.Fatal(visits, err)
	}
	sections["collaboration"] = []byte(`{
 "mp_pipeline_history/[\"11111111-1234-4123-a123-123456789022\"]":{"id":"11111111-1234-4123-a123-123456789022","object_key":"Deal","record_id":"11111111-1234-4123-a123-123456789019","pipeline_id":"11111111-1234-4123-a123-123456789013","to_stage_id":"11111111-1234-4123-a123-123456789014","entered_at":"2026-02-01T00:05:06Z"},
 "mp_pipeline_history/[\"11111111-1234-4123-a123-123456789021\"]":{"id":"11111111-1234-4123-a123-123456789021","object_key":"Deal","record_id":"11111111-1234-4123-a123-123456789019","pipeline_id":"11111111-1234-4123-a123-123456789013","from_stage_id":"11111111-1234-4123-a123-123456789014","to_stage_id":"11111111-1234-4123-a123-123456789015","entered_at":"2026-02-01T01:05:06Z"}}`)
	visits, err = PipelineVisits(sections)
	if err != nil || len(visits) != 2 || visits[0].Stage != "new" || visits[0].Exited == nil || !visits[0].Exited.Equal(visits[1].Entered) || visits[1].Stage != "won" || visits[1].Exited != nil {
		t.Fatal(visits, err)
	}
	sections["collaboration"] = bytes.ReplaceAll(sections["collaboration"], []byte("01:05:06"), []byte("02:05:06"))
	if _, err := PipelineVisits(sections); err == nil {
		t.Fatal("accepted contradictory current stage time")
	}
}

func TestLegacyPipelineBatchUsesSameOwnerAcrossRecords(t *testing.T) {
	sections := pipelineSections()
	owner, err := pipelineForRows("Deal", sections)
	if err != nil {
		t.Fatal(err)
	}
	delete(sections, "pipeline:Deal")
	for i := range 32 {
		stage := []string{"new", "won", "lost"}[i%3]
		values := map[string]any{"record_id": records.NewID(), "status": stage, "pipeline": "11111111-1234-4123-a123-123456789013", "stageEnteredAt": "2026-02-01T04:05:06Z"}
		if err := owner.convertValues(values); err != nil || len(values) != 2 || values["status"] != stage {
			t.Fatal(values, err)
		}
	}
}

func TestLegacyPipelineAlternativesKeepTheirVisitsAndWidgetScope(t *testing.T) {
	sections := pipelineSections()
	// The default is deliberately second. The two graphs share status keys,
	// but their stage UUIDs and the entry requirements are independent.
	const support = `{"id":"22222222-1234-4123-a123-123456789013","name":"Support","key":"support","stages":[
 {"id":"22222222-1234-4123-a123-123456789014","key":"new","label":"New","role":"start"},
 {"id":"22222222-1234-4123-a123-123456789015","key":"won","label":"Won","role":"success"},
 {"id":"22222222-1234-4123-a123-123456789016","key":"lost","label":"Lost","role":"failure"}],
 "transitions":[
 {"id":"22222222-1234-4123-a123-123456789017","fromStageId":"22222222-1234-4123-a123-123456789014","toStageId":"22222222-1234-4123-a123-123456789015"},
 {"id":"22222222-1234-4123-a123-123456789018","fromStageId":"22222222-1234-4123-a123-123456789014","toStageId":"22222222-1234-4123-a123-123456789016"}]}`
	sections["pipeline:Deal"] = bytes.Replace(sections["pipeline:Deal"], []byte(`"pipelines":[`), []byte(`"pipelines":[`+support+","), 1)
	files := fstest.MapFS{}
	data := maps.Clone(sections)
	if err := preparePipelines(data); err != nil {
		t.Fatal(err)
	}
	c := publishEntities(t, entityCatalog(t, files), files, data)
	models, err := pipelines.Compile(c, c.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	root := models["Deal"]
	if root.Key != "sale" || root.Selector != "pipeline" || root.Select("support") == nil || len(root.Select("support").Transitions[0].Required) != 0 {
		t.Fatal(root)
	}
	presentation := maps.Clone(sections)
	presentation["translations"] = []byte(`{"ru":{"entities":{"Deal":{"fields":{"pipeline":"Направление продаж"}}}}}`)
	presentation["layout:Deal:create"] = []byte(`{"entity":"Deal","kind":"create","formatVersion":3,"fields":["pipeline","name"]}`)
	localized := publishPipelinePresentation(t, presentation)
	layout, err := ConvertPresentation(localized, presentation)
	if err != nil || len(layout.Warnings) != 0 || len(layout.Layouts) != 1 ||
		!slices.Equal(layout.Layouts[0].Layout.Fields, []string{"pipeline"}) || localized.Translations("Deal")["ru"].Fields["pipeline"] != "Направление продаж" {
		t.Fatal(err, layout.WarningDetails, layout.Layouts)
	}
	values := map[string]any{"record_id": "22222222-1234-4123-a123-123456789019", "status": "won", "pipeline": "22222222-1234-4123-a123-123456789013", "stageEnteredAt": "2026-02-01T04:05:06+03:00"}
	sections["records:Deal"] = entityJSON(map[string]any{values["record_id"].(string): map[string]any{"identity": map[string]any{"id": values["record_id"]}, "values": values}})
	if err := PipelineValues("Deal", sections, values); err != nil || values["pipeline"] != "support" || values["stageEnteredAt"] != nil {
		t.Fatal(values, err)
	}
	sections["collaboration"] = []byte(`{
 "mp_pipeline_history/[\"22222222-1234-4123-a123-123456789022\"]":{"id":"22222222-1234-4123-a123-123456789022","object_key":"Deal","record_id":"22222222-1234-4123-a123-123456789019","pipeline_id":"22222222-1234-4123-a123-123456789013","to_stage_id":"22222222-1234-4123-a123-123456789014","entered_at":"2026-02-01T00:05:06Z","source":"activation"},
 "mp_pipeline_history/[\"22222222-1234-4123-a123-123456789021\"]":{"id":"22222222-1234-4123-a123-123456789021","object_key":"Deal","record_id":"22222222-1234-4123-a123-123456789019","pipeline_id":"22222222-1234-4123-a123-123456789013","from_stage_id":"22222222-1234-4123-a123-123456789014","to_stage_id":"22222222-1234-4123-a123-123456789015","entered_at":"2026-02-01T01:05:06Z","source":"transition","transition_id":"22222222-1234-4123-a123-123456789017"}}`)
	visits, err := PipelineVisits(sections)
	if err != nil || len(visits) != 2 || visits[0].Pipeline != "support" || visits[1].Pipeline != "support" || visits[0].Origin != "activation" || visits[1].Origin != "transition" {
		t.Fatal(visits, err)
	}
	const spec = `{"operation":"stage_duration_total","pipelineId":"22222222-1234-4123-a123-123456789013","stageId":"22222222-1234-4123-a123-123456789015","groupByStage":true,"from":"2026-01-01T01:00:00+01:00","to":"2026-03-01T00:00:00Z"}`
	sections["instancePreferences"] = []byte(`{"dashboard":{"startTab":"main","tabs":[{"id":"main","title":"Home","widgets":[
 {"id":"time","kind":"analytics","x":0,"y":0,"width":4,"height":3,"analytics":{"type":"chart","chart":"column","objectKey":"Deal","pipelineMetric":` + spec + `}}]}]}}`)
	converted, err := ConvertPresentation(c, sections)
	if err != nil || len(converted.Preferences) != 1 || len(converted.Warnings) != 0 {
		t.Fatal(err, converted.Warnings)
	}
	var dashboard struct{ Tabs []dashboardTab }
	if err := json.Unmarshal(converted.Preferences[0].Values["dashboard"], &dashboard); err != nil || len(dashboard.Tabs) != 1 || len(dashboard.Tabs[0].Widgets) != 1 {
		t.Fatal(err, dashboard)
	}
	w := dashboard.Tabs[0].Widgets[0]
	metric := property(w, "pipelineMetric")
	if w["kind"] != "bar" || metric["pipeline"] != "support" || metric["stage"] != "won" || metric["from"] != "2026-01-01T01:00:00+01:00" || metric["to"] != "2026-03-01T00:00:00Z" {
		t.Fatal(w)
	}
	owner, err := pipelineForRows("Deal", sections)
	if err != nil {
		t.Fatal(err)
	}
	b := presentationBuilder{pipelines: map[string]*pipelineOwner{"Deal": owner}}
	wrongStage := bytes.Replace([]byte(spec), []byte("22222222-1234-4123-a123-123456789015"), []byte("11111111-1234-4123-a123-123456789015"), 1)
	if _, ok := b.pipelineMetric("Deal", wrongStage); ok {
		t.Fatal("matched stage UUID of another graph")
	}
}
