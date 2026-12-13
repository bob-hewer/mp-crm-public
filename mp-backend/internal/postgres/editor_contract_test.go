package postgres

import (
	"encoding/json"
	"fmt"
	"slices"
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
		field := map[string]any{"type": "short_text"}
		if i%3 == 0 {
			field["settings"] = map[string]any{"protected": true}
		}
		fields[fmt.Sprintf("field%d", i)] = field
	}
	source, _ := json.Marshal(map[string]any{"fields": fields})
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Batch.json": {Data: source}})
	p := discussionMember(t, repo, admin, "staff@example.com")
	editor := fCreate(t, repo, admin, "Role", map[string]any{"key": "editor", "name": "Editor", "users": []any{map[string]any{"id": p.SubjectID}}})
	if err := repo.publishACL(t.Context(), admin, "Batch", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: editor.ID, Action: "read", Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	reader, tr := costReader(t, repo.RecordRepository, pool)
	selected := []string{"name", "field22", "field49", "field286"}
	mixed := slices.Clone(selected)
	for i := 0; i < 300; i += 3 {
		mixed = append(mixed, fmt.Sprintf("field%d", i))
	}
	var adminSize, fullSize int
	var fullQueries, selectedQueries int64
	var selectedSize int
	tag := ""
	for _, mode := range []string{"administrator", "full", "selected", "mixed", "cached"} {
		actor := p
		keys := selected
		switch mode {
		case "administrator":
			actor, keys = admin, nil
		case "full":
			keys = nil
		case "mixed", "cached":
			keys = mixed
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
			view, err = reader.EditorPage(t.Context(), actor, "Batch", "", keys, tag)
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
		if mode == "administrator" || mode == "full" {
			for i := range 300 {
				key := fmt.Sprintf("field%d", i)
				_, visible := view.Schema.Fields[key]
				if visible != (mode == "administrator" || i%3 != 0) {
					t.Fatalf("%s: wrong visibility for %s", mode, key)
				}
			}
			if mode == "administrator" {
				adminSize = size
				continue
			}
			fullSize, fullQueries = size, queries
			if fullSize >= adminSize {
				t.Fatal("restricted schema should omit fields")
			}
			continue
		}
		if size >= fullSize/10 || queries > fullQueries {
			t.Fatal("projection budget exceeded", size, queries)
		}
		if mode == "selected" || mode == "mixed" {
			if len(view.Schema.Fields) != len(selected) || size == 0 || view.ETag == "" {
				t.Fatal("wrong selected schema")
			}
			for _, key := range selected {
				if _, ok := view.Schema.Fields[key]; !ok {
					t.Fatal("missing authorized selection", key)
				}
			}
			if mode == "selected" {
				selectedSize, selectedQueries = size, queries
			} else if size != selectedSize || queries > selectedQueries {
				t.Fatal("protected inputs expanded schema or SQL count", size, queries)
			}
		}
		if mode == "cached" && (!view.Unchanged || size != 0) {
			t.Fatal("conditional request transmitted a body")
		}
		tag = view.ETag
	}
}
