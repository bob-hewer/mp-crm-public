package postgres

import (
	"encoding/json"
	"fmt"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/records"
)

func TestEditorValidationAndNestedRuleStates(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Batch.json": {Data: []byte(`{"fields":{"invoices":{"type":"relation_many"}},"relations":{"invoices":{"targets":["Invoice"]}}}`)},
		"definition/objects/Invoice.json": {Data: []byte(`{"fields":{
 "charged":{"type":"boolean","settings":{"presentation":{"detail":false}}},
 "amount":{"type":"decimal","settings":{"max":9007199254740993,"precision":2,"rules":{"required":[{"field":"charged","op":"eq","value":true}]}}}
 }}`)},
	})
	v, err := repo.RecordSchema(ctx, p, "Invoice")
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(v)
	var contract struct {
		Validation struct {
			Version int
			Limits  struct {
				Collection struct{ MaxItems int }
				Decimal    struct{ MaxLength int }
			}
		}
	}
	if json.Unmarshal(raw, &contract) != nil || contract.Validation.Version != 1 || contract.Validation.Limits.Collection.MaxItems != 2048 || contract.Validation.Limits.Decimal.MaxLength != 1000 || string(v.Fields["amount"].Settings["max"]) != `"9007199254740993"` {
		t.Errorf("wrong web limits %s", raw)
	}
	child := records.Node{Object: "Invoice", ID: records.NewID(), Values: map[string]any{"charged": true}}
	root := records.Node{Object: "Batch", ID: records.NewID(), Values: map[string]any{"invoices": []any{map[string]any{"id": child.ID}}}}
	view, err := repo.ProjectDraft(ctx, p, root, []records.Node{child}, nil)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ = json.Marshal(view)
	var d struct {
		RelatedRuleStates []struct {
			Object, ID string
			RuleStates map[string]records.RuleState
		}
	}
	if json.Unmarshal(raw, &d) != nil || len(d.RelatedRuleStates) != 1 || d.RelatedRuleStates[0].ID != child.ID || d.RelatedRuleStates[0].Object != "Invoice" || len(view.Preview) != 0 {
		t.Fatalf("wrong projection %s", raw)
	}
	if required := d.RelatedRuleStates[0].RuleStates["amount"].Required; required == nil || !*required {
		t.Errorf("wrong child state %s", raw)
	}
}

func TestEditorSchemaProjectionCost(t *testing.T) {
	fields := map[string]any{}
	for i := range 300 {
		fields[fmt.Sprintf("field%d", i)] = map[string]any{"type": "short_text"}
	}
	source, _ := json.Marshal(map[string]any{"fields": fields})
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Batch.json": {Data: source}})
	reader, tr := costReader(t, repo, pool)
	selected := []string{"name", "field22", "field48", "field285"}
	var fullSize int
	var fullQueries int64
	tag := ""
	for _, mode := range []string{"full", "selected", "cached"} {
		keys := selected
		if mode == "full" {
			keys = nil
		}
		if mode != "cached" {
			tag = ""
		}
		tr.n.Store(0)
		start := time.Now()
		var size int
		var view records.EditorPage
		const reads = 10
		for range reads {
			var err error
			view, err = reader.EditorPage(t.Context(), p, "Batch", "", keys, tag)
			if err != nil {
				t.Fatal(err)
			}
			if !view.Unchanged {
				b, err := json.Marshal(view.Schema)
				if err != nil {
					t.Fatal(err)
				}
				size = len(b)
			}
		}
		queries := tr.n.Load()
		t.Logf("%s bytes=%d SQL/read=%.1f mean including JSON=%s", mode, size, float64(queries)/reads, time.Since(start)/reads)
		if mode == "full" {
			fullSize, fullQueries = size, queries
			if len(view.Schema.Fields) < 300 {
				t.Fatal("truncated schema")
			}
			continue
		}
		if size >= fullSize/10 || queries > fullQueries {
			t.Fatal("projection budget exceeded", size, queries)
		}
		if mode == "selected" && (len(view.Schema.Fields) != len(keys) || size == 0 || view.ETag == "") {
			t.Fatal("missing selected schema")
		}
		if mode == "cached" && (!view.Unchanged || size != 0) {
			t.Fatal("conditional request transmitted a body")
		}
		tag = view.ETag
	}
}
