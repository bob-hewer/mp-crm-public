package transfer

import (
	"bytes"
	"errors"
	"maps"
	"testing"
	"testing/fstest"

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

func TestLegacyPipelineRebindsGraphAndOwnedCatalog(t *testing.T) {
	original := pipelineSections()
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
	if m == nil || m.Start != "new" || len(m.Stages) != 3 || len(m.Transitions) != 4 || m.Transitions[0].Required[0] != "name" || m.Transitions[0].Hooks[0] != workflowKey("11111111-1234-4123-a123-123456789020") {
		t.Fatalf("invalid model: %+v", m)
	}
	if _, _, ok := c.RecordField("Deal", "stageEnteredAt"); ok {
		t.Fatal("generated entry column leaked")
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
