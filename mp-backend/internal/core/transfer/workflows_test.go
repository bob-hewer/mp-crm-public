package transfer

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

func TestLegacyWorkflowKeepsPipelineVersionAndNewerActionDraft(t *testing.T) {
	const (
		id       = "11111111-1234-4123-a123-123456789020"
		pin      = "11111111-1234-4123-a123-123456789021"
		actionID = "11111111-1234-4123-a123-123456789022"
	)
	graph := map[string]any{
		"nodes": []map[string]string{{"id": "start", "label": "Start", "kind": "trigger"}, {"id": "step-1", "label": "Finish", "kind": "end"}},
		"edges": []map[string]string{{"source": "start", "target": "step-1"}},
	}
	published := map[string]any{"name": "Hook", "trigger": map[string]any{"kind": "pipeline_transition", "object_key": "Deal", "config": map[string]any{"publisherId": actionID, "event": map[string]any{"fields": []string{}, "filters": []string{}}}}, "graph": graph}
	draft := map[string]any{"name": "Hook", "trigger": map[string]any{"kind": "action", "config": map[string]any{"actionId": actionID}}, "graph": graph}
	action := map[string]any{"object_key": "Deal", "key": "test", "label": "Inspect", "scope": "record", "position": 10, "icon": "bolt", "color": "primary", "variant": "outline"}
	digest := sha256.Sum256(entityJSON(published))
	current := map[string]any{"id": id, "name": "Sale", "draft_json": string(entityJSON(draft)), "active": true, "published_version_id": pin}
	version := map[string]any{"id": pin, "workflow_id": id, "created_at": "2026-03-04T10:00:00Z", "definition_json": string(entityJSON(published)), "checksum": hex.EncodeToString(digest[:])}
	rows := map[string]any{
		"mp_workflow/" + string(entityJSON([]string{id})):              current,
		"mp_workflow_version/" + string(entityJSON([]string{pin})):     version,
		"mp_workflow_action/" + string(entityJSON([]string{actionID})): map[string]any{"id": actionID, "definition_json": string(entityJSON(action))},
	}
	sections := pipelineSections()
	sections["workflowDraft:"+id] = entityJSON(map[string]any{"id": id, "name": "Sale", "draft": draft})
	sections["workflowAction:"+actionID] = entityJSON(map[string]any{"id": actionID, "definition": action})
	sections["workflows"] = entityJSON(rows)
	result, err := ConvertWorkflows(sections)
	if err != nil || len(result) != 1 {
		t.Fatal(err)
	}
	w := result[0]
	if w.Key != workflowKey(id) || !w.Active || len(w.Versions) != 1 || !w.Versions[0].Trigger.Pipeline || w.Draft.Trigger.Pipeline || w.Draft.Button.Label != "Inspect" || w.Draft.Label != "Sale" || w.Draft.Start == "" {
		t.Fatal(w)
	}
	files := fstest.MapFS{}
	if err := preparePipelines(sections); err != nil {
		t.Fatal(err)
	}
	c := publishEntities(t, entityCatalog(t, files), files, sections)
	if err := w.Versions[0].Validate(c, nil); err != nil {
		t.Fatal(err)
	}
	if err := w.Draft.Validate(c, nil); err != nil {
		t.Fatal(err)
	}
	for _, change := range []struct {
		row        map[string]any
		key, wrong string
	}{{version, "checksum", "wrong"}, {version, "workflow_id", pin}, {current, "published_version_id", id}, {current, "draft_json", "{}"}} {
		prior := change.row[change.key]
		change.row[change.key] = change.wrong
		sections["workflows"] = entityJSON(rows)
		var field *records.FieldError
		if _, err := ConvertWorkflows(sections); !errors.As(err, &field) || field.Code != "legacy_workflow" {
			t.Fatalf("accepted conflicting %s: %v", change.key, err)
		}
		change.row[change.key] = prior
	}
}

func TestLegacyWorkflowRejectsUnboundRulesAndNestedMappings(t *testing.T) {
	const id = "11111111-1234-4123-a123-123456789026"
	event := map[string]any{"filters": []string{}}
	config := map[string]any{"event": event}
	values := map[string]any{"title": "literal"}
	graph := map[string]any{"nodes": []any{
		map[string]any{"id": "trigger", "kind": "trigger"},
		map[string]any{"id": "create", "kind": "create", "config": map[string]any{"objectKey": "Deal", "values": values}},
	}, "edges": []map[string]string{{"source": "trigger", "target": "create"}}}
	draft := map[string]any{"name": "Draft", "trigger": map[string]any{"kind": "create", "object_key": "Deal", "config": config}, "graph": graph}
	convert := func() error {
		sections := map[string][]byte{"workflowDraft:" + id: entityJSON(map[string]any{"id": id, "name": "Create", "draft": draft})}
		_, err := ConvertWorkflows(sections)
		return err
	}
	if err := convert(); err != nil {
		t.Fatal(err)
	}
	event["filters"] = []string{"unsupported"}
	if err := convert(); err == nil {
		t.Fatal("dropped event filter")
	}
	delete(event, "filters")
	values["title"] = []any{map[string]string{"$expr": "unsupported()"}}
	if err := convert(); err == nil {
		t.Fatal("wrote nested mapping as literal")
	}
}

func TestLegacyWorkflowRoutesStatusUpdatesThroughPipeline(t *testing.T) {
	sections := pipelineSections()
	const id = "11111111-1234-4123-a123-123456789027"
	values := map[string]any{"status": "won", "name": "Sale"}
	step := map[string]any{"kind": "update", "id": "close", "config": map[string]any{"objectKey": "Deal", "recordId": map[string]string{"$ref": "input.recordId"}, "values": values}}
	draft := map[string]any{"trigger": map[string]any{"kind": "pipeline_transition", "object_key": "Deal"}, "graph": map[string]any{
		"nodes": []any{map[string]string{"kind": "trigger", "id": "start"}, step}, "edges": []map[string]string{{"source": "start", "target": "close"}},
	}}
	convert := func() ([]RestoredWorkflow, error) {
		sections["workflowDraft:"+id] = entityJSON(map[string]any{"id": id, "name": "Close", "draft": draft})
		return ConvertWorkflows(sections)
	}
	plans, err := convert()
	if err != nil || len(plans) != 1 {
		t.Fatal(plans, err)
	}
	d := plans[0].Draft
	cmd := d.Nodes["close"].Commands[0]
	if cmd.Op != "transition" || cmd.To != "won" || len(cmd.Values) != 1 || cmd.Values["name"].Literal == nil || cmd.Version.Ref != d.Start+".version" || d.Nodes[d.Start].Kind != "read" {
		t.Fatal(d)
	}
	values["status"] = map[string]any{"$ref": "input.status"}
	if _, err := convert(); err == nil {
		t.Fatal("unrepresentable transition accepted")
	}
}
