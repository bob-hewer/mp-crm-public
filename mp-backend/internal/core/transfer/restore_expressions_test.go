package transfer

import (
	"errors"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

func TestLegacyFormulaConvertsBeforeCatalogPublication(t *testing.T) {
	doc, err := jsonutil.ParseObject([]byte(`{"formatVersion":2,"key":"Client","titleField":"name","fields":{
 "name":{"type":"short_text","formula":{"enabled":true,"expression":"let out = family; if (given != null) {out = out + ' ' + given;} if (middle != null) { out = out + ' / ' + middle; } return out;"}},
 "family":{"type":"short_text"},"given":{"type":"short_text"},"middle":{"type":"short_text"},
 "quantity":{"type":"integer"},"unitPrice":{"type":"decimal"},"discount":{"type":"decimal"},
 "total":{"type":"decimal","formula":{"enabled":true,"expression":"const base = quantity * unitPrice; let result = base - discount; if (result < 0) { return 0; } return round(result, 2);"}}
 }}`))
	if err != nil {
		t.Fatal(err)
	}
	if err := adaptExpressions(doc); err != nil {
		t.Fatal(err)
	}
	files := fstest.MapFS{}
	c := publishEntities(t, entityCatalog(t, files), files, map[string][]byte{"entity:Client": entityJSON(doc)})
	name, ok := c.Computation("Client", "name")
	if !ok {
		t.Fatal("missing computed name")
	}
	for _, row := range []struct{ family, given, middle, want any }{
		{"Root", nil, nil, "Root"}, {"Root", "First", nil, "Root First"}, {"Root", nil, "Next", "Root / Next"}, {"Root", "First", "Next", "Root First / Next"}, {nil, "First", nil, nil},
	} {
		got, err := expressions.EvaluateProgram(name.Program, map[string]expressions.Value{
			"family": {Kind: "text", Data: row.family}, "given": {Kind: "text", Data: row.given}, "middle": {Kind: "text", Data: row.middle},
		})
		if err != nil || got.Data != row.want {
			t.Fatal(got, row.want, err)
		}
	}
	total, ok := c.Computation("Client", "total")
	if !ok {
		t.Fatal("missing computed total")
	}
	for _, tc := range []struct{ discount, want string }{{"2", "4.25"}, {"7", "0"}} {
		got, err := expressions.EvaluateProgram(total.Program, map[string]expressions.Value{
			"quantity": {Kind: "integer", Data: int64(2)}, "unitPrice": {Kind: "decimal", Data: "3.125"}, "discount": {Kind: "decimal", Data: tc.discount},
		})
		if err != nil || got.Data != tc.want {
			t.Fatal(got, tc.want, err)
		}
	}
}

func TestLegacyFormulaWarnsOnlyForEnabledOrdinaryFields(t *testing.T) {
	catalog := entityCatalog(t, fstest.MapFS{})
	for _, enabled := range []bool{false, true} {
		plan := RestorePlan{Policies: map[string]metadata.ObjectACL{}}
		entry := map[string]any{"type": "short_text", "formula": map[string]any{"enabled": enabled, "expression": "given + ' ' + family"}}
		doc := map[string]any{"key": "Customer", "formatVersion": 2, "titleField": "name", "fields": map[string]any{
			"name": entry, "caption": entry, "family": map[string]any{"type": "short_text"}, "given": map[string]any{"type": "short_text"},
			"result": map[string]any{"type": "expression", "config": map[string]any{"expressionTemplate": map[string]any{"source": "{given} {family}"}}},
		}}
		sections := map[string][]byte{"entity:Customer": entityJSON(doc)}
		if err := plan.adaptDefinitions(catalog, sections); err != nil {
			t.Fatal(err)
		}
		if enabled && (len(plan.Warnings) != 1 || plan.Warnings[0] != "legacy_formula_stored") || !enabled && len(plan.Warnings) != 0 {
			t.Fatal(enabled, plan.Warnings)
		}
	}
}

func TestLegacyFormulaDoesNotPromoteUnknownProgramsToText(t *testing.T) {
	for _, source := range []string{"bad()", "if (x) { return 0; }", "let n = 0; let n = 1; return n;", "const value = 2; value = 3; return value;", "return 'broken", "return 0; return 1;", strings.Repeat("x + ", 513) + "x", "return 'nul\\u0000';"} {
		doc := map[string]any{"key": "Deal", "fields": map[string]any{"name": map[string]any{"formula": map[string]any{"enabled": true, "expression": source}}}}
		var issue *records.FieldError
		if err := adaptExpressions(doc); !errors.As(err, &issue) || issue.Code != "legacy_formula" || issue.Field != "name" {
			t.Fatalf("accepted %.28q: %v", source, err)
		}
	}
}

func TestLegacyFormulaBranchesAndFallbacks(t *testing.T) {
	fields := map[string]expressions.Value{
		"first": {Kind: "text", Data: nil}, "next": {Kind: "text", Data: "Bill"}, "flag": {Kind: "boolean", Data: true},
		"price": {Kind: "decimal", Data: "3.65"},
	}
	kind := func(key string) (string, error) { return fields[key].Kind, nil }
	for _, tc := range []struct {
		source string
		want   any
	}{
		{`coalesce(null, first, next, 'fallback')`, "Bill"},
		{`first ?? 'a; "literal"'`, `a; "literal"`},
		{`if (flag && first == null) { return concat(next, ' / ', next); } else { return "other"; }`, "Bill / Bill"},
		{`(!flag || first != null) ? false : true`, true},
		{`round(max(abs(-price), min(2, 4)), 1)`, "3.7"},
	} {
		compiled, ok := convertExpression(tc.source, nil)
		if !ok {
			t.Fatal(tc.source)
		}
		program, err := formula.Compile(compiled, kind)
		if err != nil {
			t.Fatal(compiled, err)
		}
		got, err := expressions.EvaluateProgram(program, fields)
		if err != nil || got.Data != tc.want {
			t.Fatal(compiled, got, tc.want, err)
		}
	}
}

func TestLegacyFormulaPreservesDerivedStorageAndRejectsChangedSemantics(t *testing.T) {
	doc, err := jsonutil.ParseObject([]byte(`{"formatVersion":2,"key":"Item","titleField":"name","fields":{
 "name":{"type":"short_text"},"qty":{"type":"integer"},"parent":{"type":"relation"},"children":{"type":"relation_many"},
 "parentQty":{"type":"lookup","storage":"virtual","config":{"calculation":{"path":"parent.qty"}}},
 "total":{"type":"rollup","config":{"calculation":{"path":"children.qty","filter":[],"aggregate":"sum"}}}},
 "relations":{"parent":{"kind":"many_to_one","sourceField":"parent","target":"Item","targetField":"children"}}}`))
	if err != nil {
		t.Fatal(err)
	}
	if err := adaptExpressions(doc); err != nil {
		t.Fatal(err)
	}
	files := fstest.MapFS{}
	c := publishEntities(t, entityCatalog(t, files), files, map[string][]byte{"entity:Item": entityJSON(doc)})
	parent, ok := c.Computation("Item", "parentQty")
	if !ok || parent.Stored {
		t.Fatal(parent)
	}
	total, ok := c.Computation("Item", "total")
	if !ok || !total.Stored || total.Program.Root.Name != "SUM" {
		t.Fatal(total)
	}
	for _, raw := range []string{
		`{"type":"rollup","config":{"calculation":{"path":"children.qty","filter":"active == true","aggregate":"sum"}}}`,
		`{"type":"lookup","config":{"calculation":{"path":"parent.qty","mode":"copy_once"}}}`,
	} {
		value, err := jsonutil.ParseObject([]byte(raw))
		if err != nil {
			t.Fatal(err)
		}
		doc["fields"] = map[string]any{"calculated": value}
		if err := adaptExpressions(doc); err == nil {
			t.Fatal(raw)
		}
	}
}
