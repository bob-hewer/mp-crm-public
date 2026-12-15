package transfer

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"slices"
	"strconv"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

func TestLegacyWorkflowUsesCurrentActionOnPublishedGraph(t *testing.T) {
	const (
		id       = "11111111-1234-4123-a123-123456789028"
		pin      = "11111111-1234-4123-a123-123456789029"
		actionID = "11111111-1234-4123-a123-123456789030"
	)
	sections := pipelineSections()
	files := fstest.MapFS{}
	if err := preparePipelines(sections); err != nil {
		t.Fatal(err)
	}
	catalog := publishEntities(t, entityCatalog(t, files), files, sections)
	for _, tt := range []struct {
		name, ref, mode string
		want            []string
	}{
		{"API only", actionID, "api", []string{"api"}},
		{"workflow ID fallback", "", "api", []string{"api"}},
		{"button only", actionID, "button", []string{"button"}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			config := map[string]any{"action": map[string]string{"key": "old", "label": "Old", "mode": "button_api", "object_key": "OldDeal"}}
			currentID := id
			if tt.ref != "" {
				config["actionId"] = tt.ref
				currentID = tt.ref
			}
			trigger := map[string]any{"kind": "action", "object_key": "OldDeal", "config": config}
			draft := map[string]any{"name": "Draft", "trigger": trigger, "graph": map[string]any{}}
			published := entityJSON(map[string]any{"name": "Published", "trigger": trigger, "graph": map[string]any{
				"nodes": []map[string]string{{"id": "start", "label": "Start", "kind": "trigger"}, {"id": "done", "label": "Done", "kind": "end"}},
				"edges": []map[string]string{{"source": "start", "target": "done"}},
			}})
			current := map[string]any{"object_key": "Deal", "key": "new-key", "label": "New", "scope": "object", "mode": tt.mode, "position": 0}
			digest := sha256.Sum256(published)
			rows := map[string]any{
				"mp_workflow/" + string(entityJSON([]string{id})): map[string]any{
					"id": id, "name": "Draft", "draft_json": string(entityJSON(draft)), "active": true, "published_version_id": pin,
				},
				"mp_workflow_version/" + string(entityJSON([]string{pin})): map[string]any{
					"id": pin, "workflow_id": id, "created_at": "2026-03-04T10:00:00Z", "definition_json": string(published), "checksum": hex.EncodeToString(digest[:]),
				},
				"mp_workflow_action/" + string(entityJSON([]string{currentID})): map[string]any{"id": currentID, "definition_json": string(entityJSON(current))},
			}
			result, err := ConvertWorkflows(map[string][]byte{"workflows": entityJSON(rows)})
			if err != nil || len(result) != 1 || !result[0].Active || len(result[0].Versions) != 1 {
				t.Fatal(result, err)
			}
			version := result[0].Versions[0]
			for _, def := range []workflows.Definition{result[0].Draft, version} {
				if def.Object != "Deal" || def.Scope != "object" || def.Button.Label != "New" || def.Button.Position != 0 || !slices.Equal(def.Placements, tt.want) {
					t.Fatal(def)
				}
			}
			if version.Start != "done" || version.Label != "Published" || result[0].Draft.Start != "" {
				t.Fatal("lost published graph or replaced draft")
			}
			if err := version.Validate(catalog, nil); err != nil {
				t.Fatal(err)
			}
			// A referenced catalogue entry is mandatory even with a usable
			// embedded snapshot. Older self-contained actions need no entry.
			delete(rows, "mp_workflow_action/"+string(entityJSON([]string{currentID})))
			embedded, err := ConvertWorkflows(map[string][]byte{"workflows": entityJSON(rows)})
			if tt.ref != "" {
				if err == nil {
					t.Fatal("used stale snapshot for missing actionId")
				}
			} else if err != nil || len(embedded) != 1 || embedded[0].Versions[0].Button.Label != "Old" {
				t.Fatal(embedded, err)
			}
		})
	}
}

func TestLegacyWorkflowRejectsEmbeddedActionOnDifferentObject(t *testing.T) {
	trigger := map[string]any{"kind": "action", "object_key": "Deal", "config": map[string]any{
		"action": map[string]any{"object_key": "Other", "label": "Inspect", "key": "inspect"},
	}}
	var d workflows.Definition
	if err := (workflowActions{}).trigger(&d, trigger, true); err == nil {
		t.Fatal("changed the object of a published graph without a catalogue override")
	}
}

func TestLegacyWorkflowActionColors(t *testing.T) {
	const id = "11111111-1234-4123-a123-123456789033"
	action := map[string]any{"object_key": "Deal", "key": "inspect", "label": "Inspect", "icon": "bolt"}
	trigger := map[string]any{"kind": "action", "object_key": "Deal", "config": map[string]any{"action": action}}
	convert := func(color string) ([]RestoredWorkflow, error) {
		action["color"] = color
		draft := map[string]any{"trigger": trigger, "graph": map[string]any{}}
		return ConvertWorkflows(map[string][]byte{"workflowDraft:" + id: entityJSON(map[string]any{"id": id, "name": "Draft", "draft": draft})})
	}
	for color, want := range map[string]string{
		"#3b82f6": "blue", "#1E40AF": "blue", "#dcfce7": "green", "#fee2e2": "red",
		"#e4e4e7": "slate", "#67e8f9": "teal", "#efb100": "orange", "#6366f1": "blue",
		"#FF0000": "red", "#0BC049": "green", "#EC4899": "pink", "#ffffff": "slate",
		"primary": "", "pink": "pink",
	} {
		rows, err := convert(color)
		if err != nil || len(rows) != 1 || rows[0].Draft.Button.Color != want {
			t.Errorf("%s: want %q, got %v, %v", color, want, rows, err)
		}
	}
	for _, invalid := range []string{"#aabbcc00", "#123", "3b82f6", "blue ", "#zzzzzz"} {
		if _, err := convert(invalid); err == nil {
			t.Errorf("accepted %q", invalid)
		}
	}
}

func TestLegacyWorkflowStandaloneAction(t *testing.T) {
	const id = "11111111-1234-4123-a123-123456789032"
	action := map[string]any{"object_key": "Deal", "key": "inspect", "label": "Inspect", "target": "selection", "mode": "button",
		"placements": []map[string]any{{"surface": "bulk", "position": 5}}}
	convert := func() ([]RestoredWorkflow, error) {
		return ConvertWorkflows(map[string][]byte{
			"workflowAction:" + id: entityJSON(map[string]any{"id": id, "definition": action}),
		})
	}
	rows, err := convert()
	if err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	p := rows[0]
	if p.Active || len(p.Versions) != 0 || !workflows.ValidName(p.Key) || p.Key == workflowKey(id) ||
		p.Draft.Start != "" || p.Draft.Nodes == nil || len(p.Draft.Nodes) != 0 || p.Draft.ValidateDraft() != nil ||
		p.Draft.Label != "Inspect" || p.Draft.Button.Label != "Inspect" || p.Draft.Button.Position != 5 ||
		p.Draft.Object != "Deal" || p.Draft.Scope != "selection" || !slices.Equal(p.Draft.Placements, []string{"button"}) {
		t.Fatal(p)
	}
	action["key"], action["label"] = "rename", "Renamed"
	rows, err = convert()
	if err != nil || len(rows) != 1 || rows[0].Key != p.Key {
		t.Fatal("key changed on rename", rows, err)
	}
	action["position"] = -101
	if _, err := convert(); err == nil {
		t.Fatal("accepted invalid standalone button")
	}
}

func TestLegacyWorkflowActionPlacements(t *testing.T) {
	const id = "11111111-1234-4123-a123-123456789031"
	action := map[string]any{"object_key": "Deal", "key": "show_deal", "label": "Inspect", "grouped": false}
	cfg := map[string]any{"action": action}
	convert := func() ([]RestoredWorkflow, error) {
		trigger := map[string]any{"kind": "action", "object_key": "Deal", "config": cfg}
		draft := map[string]any{"trigger": trigger, "graph": map[string]any{}}
		return ConvertWorkflows(map[string][]byte{"workflowDraft:" + id: entityJSON(map[string]any{"id": id, "name": "Draft", "draft": draft})})
	}
	action["placements"] = []map[string]any{
		{"surface": "other.view", "position": -7}, {"surface": "kanban", "position": -2}, {"surface": "list", "position": 17},
		{"surface": "compact", "position": 23}, {"surface": "modal", "position": -1},
	}
	check := func(scope string, position int) {
		t.Helper()
		result, err := convert()
		if err != nil || len(result) != 1 {
			t.Fatal(result, err)
		}
		d := result[0].Draft
		if d.Scope != scope || d.Button.Position != position || !slices.Equal(d.Placements, []string{"button", "api"}) {
			t.Fatal(d)
		}
	}
	check("record", 23)
	action["target"] = "entity"
	check("object", -2)
	action["target"] = "selection"
	check("selection", -7)
	action["placements"] = []map[string]any{{"surface": "record", "position": -1}, {"surface": "bulk"}}
	check("selection", 10)
	action["scope"], action["position"] = "selection", 0
	check("selection", 0)

	many := []map[string]any{}
	for i := range 33 {
		many = append(many, map[string]any{"surface": "view" + strconv.Itoa(i)})
	}
	for _, invalid := range []struct {
		key   string
		value any
	}{
		{"target", "record"}, {"target", "object"}, {"target", nil}, {"scope", ""}, {"position", nil},
		{"unknown", 1}, {"key", "invalid.key"}, {"label", "  "}, {"mode", "other"}, {"icon_only", nil},
		{"position", -101}, {"position", 0.1}, {"position", "0"}, {"variant", ""},
		{"placements", many}, {"placements", nil}, {"placements", "list"},
		{"placements", []map[string]any{{"surface": "bulk"}, {"surface": "bulk"}}},
		{"placements", []map[string]any{{"surface": "bad surface"}}},
		{"placements", []map[string]any{{"surface": "list", "extra": true}}},
		{"placements", []map[string]any{{"surface": "list", "position": 101}}},
		{"placements", []map[string]any{{"surface": "list", "position": "10"}}},
		{"placements", []map[string]any{{"surface": "list", "position": nil}}},
	} {
		before, exists := action[invalid.key]
		action[invalid.key] = invalid.value
		var field *records.FieldError
		if _, err := convert(); !errors.As(err, &field) || field.Code != "legacy_workflow" {
			t.Errorf("accepted %s = %v", invalid.key, invalid.value)
		}
		if exists {
			action[invalid.key] = before
		} else {
			delete(action, invalid.key)
		}
	}
	for _, ref := range []any{"", false, "bad", id} {
		cfg["actionId"] = ref
		if _, err := convert(); err == nil {
			t.Errorf("used embedded action for missing or invalid reference %v", ref)
		}
	}
}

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
	// The separate action table may reuse a workflow UUID. This pipeline's
	// publication is not an action, and its newer draft explicitly points at a
	// different action. Neither may be overwritten by the unbound entry.
	unbound := map[string]string{"object_key": "Deal", "key": "other", "label": "Other", "mode": "api"}
	sections["workflowAction:"+id] = entityJSON(map[string]any{"id": id, "definition": unbound})
	both, err := ConvertWorkflows(sections)
	if err != nil || len(both) != 2 {
		t.Fatal(both, err)
	}
	for _, p := range both {
		if p.Key == w.Key {
			if !p.Active || p.Draft.Button.Label != "Inspect" || len(p.Versions) != 1 || !p.Versions[0].Trigger.Pipeline {
				t.Fatal("changed original workflow", p)
			}
		} else if p.Active || len(p.Versions) != 0 || p.Draft.Button.Label != "Other" || !slices.Equal(p.Draft.Placements, []string{"api"}) {
			t.Fatal("lost standalone action", p)
		}
	}
	delete(sections, "workflowAction:"+id)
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
