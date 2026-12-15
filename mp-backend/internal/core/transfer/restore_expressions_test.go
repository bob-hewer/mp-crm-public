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

// Exercise the source conversion, manager overrides and a fresh catalog read.
// The archive can contain either the original scalar source or a v2 envelope.
func restoredTextProgram(t *testing.T, source string, tagged bool) *formula.Program {
	t.Helper()
	var expression any = source
	if tagged {
		expression = map[string]any{"version": 2, "source": "{{ " + source + " }}"}
	}
	doc := map[string]any{"formatVersion": 2, "key": "Client", "titleField": "name", "fields": map[string]any{
		"name": map[string]any{"type": "short_text", "formula": map[string]any{"enabled": true, "expression": expression}},
		"a":    map[string]any{"type": "short_text"}, "b": map[string]any{"type": "short_text"}, "c": map[string]any{"type": "short_text"},
	}}
	files := fstest.MapFS{}
	current := entityCatalog(t, files)
	sections := map[string][]byte{"entity:Client": entityJSON(doc)}
	plan := RestorePlan{Policies: map[string]metadata.ObjectACL{}}
	if err := plan.adaptDefinitions(current, sections); err != nil {
		t.Fatal(err)
	}
	next := publishEntities(t, current, files, sections)
	name, ok := next.Computation("Client", "name")
	if !ok || name.Program.Result != "text" {
		t.Fatal("missing title expression")
	}
	return name.Program
}

func TestLegacyFormulaIndependentAssignmentsPreserveNameSpacing(t *testing.T) {
	const source = `let result = ""; let first = ""; let last = ""; let middle = "";
		if (a != null) { first = a; }
		if (b != null) { last = " " + b; }
		if (c != null) { middle = " " + c; }
		result = first + middle + last;
		return result;`
	const conditional = `const first = a != null ? a : "";
		const last = b == null ? "" : " " + b;
		const middle = c != null ? " " + c : "";
		return first + middle + last;`
	// Each row contains the original interpreter results for c = null, "", "C".
	// An empty string passes the null check and contributes a space.
	for _, tc := range []struct {
		source string
		tagged bool
	}{{source, false}, {source, true}, {conditional, true}} {
		program := restoredTextProgram(t, tc.source, tc.tagged)
		for _, row := range []struct {
			a, b any
			want [3]string
		}{
			{nil, nil, [3]string{"", " ", " C"}},
			{nil, "", [3]string{" ", "  ", " C "}},
			{nil, "B", [3]string{" B", "  B", " C B"}},
			{"", nil, [3]string{"", " ", " C"}},
			{"", "", [3]string{" ", "  ", " C "}},
			{"", "B", [3]string{" B", "  B", " C B"}},
			{"A", nil, [3]string{"A", "A ", "A C"}},
			{"A", "", [3]string{"A ", "A  ", "A C "}},
			{"A", "B", [3]string{"A B", "A  B", "A C B"}},
		} {
			for i, c := range []any{nil, "", "C"} {
				got, err := expressions.EvaluateProgram(program, map[string]expressions.Value{
					"a": {Kind: "text", Data: row.a}, "b": {Kind: "text", Data: row.b}, "c": {Kind: "text", Data: c},
				})
				if err != nil || got.Data != row.want[i] {
					t.Fatalf("%s tagged=%t inputs=%#v/%#v/%#v: got %#v, want %q (%v)", tc.source, tc.tagged, row.a, row.b, c, got.Data, row.want[i], err)
				}
			}
		}
	}
}

func TestLegacyFormulaTextNullPolicies(t *testing.T) {
	for _, source := range []string{
		`let label = a; label = label + " / " + b; return label;`,
		`return a . " / " . b;`,
		`return concat(a, " / ", b);`,
	} {
		for _, tagged := range []bool{false, true} {
			program := restoredTextProgram(t, source, tagged)
			for _, row := range []struct {
				a, b any
				want string
			}{
				{nil, nil, " / "}, {nil, "B", " / B"}, {"A", nil, "A / "}, {"", "B", " / B"}, {"A", "B", "A / B"},
			} {
				var want any = row.want
				if !tagged && (row.a == nil || row.b == nil) {
					want = nil
				}
				got, err := expressions.EvaluateProgram(program, map[string]expressions.Value{
					"a": {Kind: "text", Data: row.a}, "b": {Kind: "text", Data: row.b},
				})
				if err != nil || got.Data != want {
					t.Errorf("%s tagged=%t inputs=%#v/%#v: got %#v, want %#v (%v)", source, tagged, row.a, row.b, got.Data, want, err)
				}
			}
		}
	}
}

func TestLegacyFormulaBranchScopeAndNullChecks(t *testing.T) {
	for _, tc := range []struct {
		source string
		want   [4]any
	}{
		{`if (!(a != null)) { return "X" + a; } return a;`, [4]any{"X", "A", "X", "A"}},
		{`let label = a; if (label != null) { label = b; return "X" + label; } return "-";`, [4]any{"-", "X", "-", "XB"}},
		{`let label = "old"; if (a == null) { return "none"; } else { let b = "local"; label = "new"; } return label + " " + b;`, [4]any{"none", "new ", "none", "new B"}},
		{`if (a != null) { return a; } b;`, [4]any{nil, "A", "B", "A"}},
		{`return a . null . b;`, [4]any{"", "A", "B", "AB"}},
	} {
		program := restoredTextProgram(t, tc.source, true)
		for i, row := range []struct{ a, b any }{{nil, nil}, {"A", nil}, {nil, "B"}, {"A", "B"}} {
			got, err := expressions.EvaluateProgram(program, map[string]expressions.Value{
				"a": {Kind: "text", Data: row.a}, "b": {Kind: "text", Data: row.b},
			})
			if err != nil || got.Data != tc.want[i] {
				t.Errorf("%s inputs=%#v/%#v: got %#v, want %#v (%v)", tc.source, row.a, row.b, got.Data, tc.want[i], err)
			}
		}
	}
}

func TestLegacyFormulaEnabledAndDisabledColumns(t *testing.T) {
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
		if len(plan.Warnings) != 0 {
			t.Fatal(enabled, plan.Warnings)
		}
		c := publishEntities(t, catalog, fstest.MapFS{}, sections)
		for _, key := range []string{"name", "caption"} {
			calc, ok := c.Computation("Customer", key)
			if ok != enabled || enabled && (!calc.Stored || calc.SettingKind != metadata.FieldFormula) {
				t.Fatal(enabled, key, calc)
			}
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
