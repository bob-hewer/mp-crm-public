package metadata

import (
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/resources"
)

func TestExpressionProgramsPublishedWithMetadata(t *testing.T) {
	const doc = `{"fields":{
 "qty":{"type":"integer","settings":{"query":{"filter":false}}},
 "price":{"type":"decimal"},
 "total":{"type":"expression","settings":{"expressionTemplate":{"source":"{qty} * {price}"}}},
 "label":{"type":"expression","settings":{"expressionTemplate":{"source":"Итого {{ ROUND({total}, 2) }}"}}},
 "discount":{"type":"decimal","settings":{"formula":{"enabled":true,"expression":"{price} * 0.1"}}},
 "unused":{"type":"decimal","settings":{"formula":{"enabled":false,"expression":"{missing}"}}},
 "parent":{"type":"relation"},
 "children":{"type":"relation_many"},
 "sum":{"type":"expression","settings":{"expressionTemplate":{"source":"SUM({children.price})"}}}
 },"relations":{"parent":{"targets":["Item"]},"children":{"targets":["Item"],"inverseOf":"parent"}}}`
	load := func(text string) (*Catalog, error) {
		return Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Item.json": text}))
	}
	c, err := load(doc)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(c.Definitions())
	if strings.Contains(string(raw), `"dependencies"`) {
		t.Fatal("generated data leaked into authored definitions")
	}
	expected := map[string]string{"total": "decimal", "label": "text", "sum": "decimal", "discount": "decimal"}
	for _, o := range c.ManagerView().Objects {
		if o.Key != "Item" {
			continue
		}
		for _, f := range o.Fields {
			if f.Program == nil {
				continue
			}
			if f.Program.Result != expected[f.Key] || len(f.Program.Dependencies) == 0 || f.Program.Version != 1 {
				t.Fatalf("%s: %+v", f.Key, f.Program)
			}
			if f.Key == "total" {
				f.Program.Dependencies[0] = "mutated"
				f.Program.Root.Args[0].Path = "mutated"
			}
			delete(expected, f.Key)
		}
	}
	if len(expected) != 0 {
		t.Fatal("missing programs", expected)
	}
	fresh, _ := json.Marshal(c.ManagerView())
	if strings.Contains(string(fresh), "mutated") {
		t.Fatal("program aliases catalog")
	}
	d := c.Definitions()
	p := d.Protection["objects/Item"]
	p.Fields["total"].Settings["/settings/expressionTemplate/source"] = SettingAccess{}
	d.Protection["objects/Item"] = p
	hidden, err := Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	for _, o := range hidden.ManagerView().Objects {
		if o.Key == "Item" {
			for _, f := range o.Fields {
				if f.Key == "total" && f.Program != nil {
					t.Fatal("private source exposed")
				}
			}
		}
	}
	for _, bad := range []string{"{missing}", "{qty} +", "{label}", "{$source.price}", "{children.price}", "SUM({children.children.price})"} {
		_, err := load(strings.Replace(doc, "{qty} * {price}", bad, 1))
		issue, ok := ObjectChangeIssue(err)
		if !ok || issue.Object != "Item" || issue.Code != "invalid_expression" || issue.Field != "total" || issue.Path != "/fields/total/settings/expressionTemplate/source" {
			t.Errorf("%s: %+v %v", bad, issue, err)
		}
	}
}

func TestStoredCurrentTimeDependencies(t *testing.T) {
	load := func(source string) (*Catalog, error) {
		return Load(resources.Factory(), sourceFiles(map[string]string{
			"definition/objects/Item.json": source,
		}))
	}
	for _, source := range []string{
		`{"fields":{"peers":{"type":"relation_many"},"today":{"type":"expression","settings":{"expressionTemplate":{"source":"TODAY()"}}},"stored":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"MAX({peers.today})"}}}},"relations":{"peers":{"targets":["Item"]}}}`,
		`{"fields":{"peers":{"type":"relation_many"},"today":{"type":"expression","settings":{"expressionTemplate":{"source":"TODAY()"}}},"stored":{"type":"rollup","settings":{"materialized":true,"calculation":{"path":"peers.today","aggregate":"max"}}}},"relations":{"peers":{"targets":["Item"]}}}`,
		`{"fields":{"clockDay":{"type":"expression","settings":{"expressionTemplate":{"source":"TODAY()"}}},
			"peers":{"type":"relation_many"},
			"summary":{"type":"rollup","settings":{"materialized":true,"calculation":{"path":"peers","aggregate":"count","filter":{"op":"not","args":[{"field":"clockDay","op":"isNull"}]}}}}},"relations":{"peers":{"targets":["Item"]}}}`,
		`{"fields":{"stored":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"NOW()"}}}}}`,
		`{"fields":{"today":{"type":"expression","settings":{"expressionTemplate":{"source":"TODAY()"}}},"stored":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{today}"}}}}}`,
	} {
		if _, err := load(source); err == nil {
			t.Errorf("stored clock dependency accepted: %s", source)
		}
	}
	if c, err := load(`{"fields":{"today":{"type":"expression","settings":{"expressionTemplate":{"source":"TODAY()"}}},"live":{"type":"expression","settings":{"expressionTemplate":{"source":"{today}"}}}}}`); err != nil || c == nil {
		t.Errorf("virtual clock dependency rejected: %v", err)
	}
}

func TestIndexedProjectionDiagnostics(t *testing.T) {
	for _, path := range []string{"children.-1.name", "children.01.name", "parent.0.name", "children.0.1.name"} {
		raw := `{"fields":{"parent":{"type":"relation"},"children":{"type":"relation_many"},"result":{"type":"expression","settings":{"expressionTemplate":{"source":"{` + path + `}"}}}},"relations":{"parent":{"targets":["Item"]},"children":{"targets":["Item"],"inverseOf":"parent"}}}`
		_, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Item.json": raw}))
		issue, ok := ObjectChangeIssue(err)
		if !ok || issue.Field != "result" || issue.Code != "invalid_expression" || issue.Params["start"] == nil {
			t.Errorf("%s: %v, %+v", path, err, issue)
		}
	}
}

func TestComputedFieldBindings(t *testing.T) {
	const doc = `{"fields":{
	  "qty":{"type":"integer"},
	  "parent":{"type":"relation"},
	  "children":{"type":"relation_many"},
	  "subject":{"type":"parent"},
	  "parentQty":{"type":"lookup","settings":{"materialized":true,"calculation":{"path":"parent.qty","mode":"copy_on_relation_change"}}},
	  "parentOnce":{"type":"lookup","settings":{"materialized":true,"calculation":{"path":"parent.qty","mode":"copy_once"}}},
	  "live":{"type":"lookup","settings":{"calculation":{"path":"parent.qty"}}},
	  "sum":{"type":"rollup","settings":{"materialized":true,"calculation":{"path":"children.qty","aggregate":"sum"}}},
	  "total":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{sum} + {parentQty}"}}}
	},"relations":{"parent":{"targets":["Item"]},"children":{"targets":["Item"],"inverseOf":"parent"},"subject":{"targets":["Item","User"]}}}`
	load := func(text string) (*Catalog, error) {
		return Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Item.json": text}))
	}
	c, err := load(doc)
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		key, mode, result, op string
		stored                bool
	}{
		{"parentQty", "copy_on_relation_change", "integer", "field", true},
		{"parentOnce", "copy_once", "integer", "field", true},
		{"live", "sync", "integer", "field", false},
		{"sum", "sync", "decimal", "call", true},
		{"total", "sync", "decimal", "+", true},
	} {
		got, ok := c.Computation("Item", test.key)
		if !ok || got.Mode != test.mode || got.Stored != test.stored || got.Program.Result != test.result || got.Program.Root.Op != test.op {
			t.Fatalf("%s: %+v", test.key, got)
		}
		if _, ok := c.RecordInputField("Item", test.key); ok {
			t.Fatalf("writable computation %s", test.key)
		}
		got.Program.Root.Op = "mutated"
		if next, _ := c.Computation("Item", test.key); next.Program.Root.Op != test.op {
			t.Fatal("program aliases catalog")
		}
	}
	for path, kind := range map[string]string{"parent.parentQty": "integer", "sum": "decimal", "children.total": "decimal[]"} {
		bound, err := c.CalculationPath("Item", path)
		if err != nil || bound.Kind != kind {
			t.Errorf("%s: %+v %v", path, bound, err)
		}
	}
	// The operation and source path are both recoverable from a program.
	if c.VisibleProgram("Item", "sum") == nil || c.VisibleProgram("Item", "parentQty") == nil {
		t.Fatal("configured calculations missing from the manager")
	}
	definitions := c.Definitions()
	protection := definitions.Protection["objects/Item"]
	protection.Fields["sum"].Settings["/settings/calculation/aggregate"] = SettingAccess{}
	protection.Fields["parentQty"].Settings["/settings/calculation/path"] = SettingAccess{}
	definitions.Protection["objects/Item"] = protection
	restricted, err := Compile(definitions)
	if err != nil {
		t.Fatal(err)
	}
	if restricted.VisibleProgram("Item", "sum") != nil || restricted.VisibleProgram("Item", "parentQty") != nil {
		t.Fatal("program disclosed a protected source")
	}
	rollup, _ := c.AvailableTypeSettings("rollup")
	if rollup["calculation"].Shape.Properties["filter"].Kind != "document" {
		t.Fatal("missing member filter in rollup declaration")
	}
	if _, err := load(strings.Replace(doc, `"aggregate":"sum"`, `"aggregate":"sum","filter":"false"`, 1)); err == nil {
		t.Fatal("unsupported filter silently ignored")
	}
	filtered := func(predicate string) (*Catalog, error) {
		return load(strings.Replace(doc, `"aggregate":"sum"`, `"aggregate":"sum","filter":`+predicate, 1))
	}
	limited, err := filtered(`{"op":"gt","field":"qty","value":{"field":"parent.qty"}}`)
	if err != nil {
		t.Fatal(err)
	}
	agg, _ := limited.Computation("Item", "sum")
	if limited.VisibleProgram("Item", "sum") != nil || agg.Filter == nil || agg.Filter.Object != "Item" || len(agg.Filter.Inputs) != 2 {
		t.Fatal("filtered aggregate exposed an incomplete program or lost its member inputs")
	}
	if !limited.CalculationSourceVisible("Item", "sum") {
		t.Fatal("visible predicate blocked source subscriptions")
	}
	hidden := limited.Definitions()
	hidden.Protection["objects/Item"].Fields["sum"].Settings["/settings/calculation/filter"] = SettingAccess{}
	private, err := Compile(hidden)
	if err != nil {
		t.Fatal(err)
	}
	if private.CalculationSourceVisible("Item", "sum") {
		t.Fatal("protected predicate exposed source dependencies")
	}
	agg.Filter.Inputs[0].Projection.Attribute.Key = "other"
	agg.Filter.Raw[0] = 0
	fresh, _ := limited.Computation("Item", "sum")
	if fresh.Filter.Inputs[0].Projection.Attribute.Key != "qty" || fresh.Filter.Raw[0] != '{' {
		t.Fatal("member filter aliases catalog")
	}
	for _, predicate := range []string{
		`{"op":"isNull","field":"parent"}`,
		`{"op":"has","field":"parent","value":"12345678-1234-4234-8234-123456789abc"}`,
	} {
		withLink, err := filtered(predicate)
		if err != nil {
			t.Fatal(err)
		}
		rollup, _ := withLink.Computation("Item", "sum")
		input := rollup.Filter.Inputs[0].Projection
		if input.Kind != "relation" || input.Object != "Item" || input.Target != "Item" || input.Attribute.Key != "parentId" {
			t.Fatalf("missing member link dependency: %+v", input)
		}
	}
	tooDeep := strings.Replace(doc, `"path":"children.qty"`, `"path":"parent.children.qty","filter":{"op":"isNull","field":"parent"}`, 1)
	if _, err := load(tooDeep); err == nil {
		t.Fatal("terminal relation exceeded the rollup hop limit")
	}
	for _, invalid := range []string{
		`{"op":"isNull","field":"children"}`,
		`{"op":"isNull","field":"subject:Item"}`,
		`{"op":"has","field":"parent","value":{"context":"actor"}}`,
		`{"op":"has","field":"parent","value":{"field":"parent"}}`,
		`{"op":"eq","field":"qty","value":{"field":"parent"}}`,
		`{"op":"eq","field":"sum","value":"1"}`,
		`{"op":"eq","field":"qty","value":{"field":"total"}}`,
		`{"op":"isNull","field":"parent.parent.qty"}`,
		`{"op":"isNull","field":"children.qty"}`,
		`{"op":"isNull","field":"missing"}`,
		`{"op":"eq","field":"qty","value":{"expr":"1"}}`,
		`{"op":"eq","field":"createdAt","value":{"context":"now"}}`,
	} {
		if _, err := filtered(invalid); err == nil {
			t.Errorf("accepted rollup filter %s", invalid)
		}
	}
	for _, bad := range [][2]string{
		{`"materialized":true`, `"materialized":false`},
		{`"calculation":{"path":"parent.qty","mode":"copy_on_relation_change"}`, `"label":"No source"`},
		{"parent.qty", "qty"},
		{"parent.qty", "children.qty"},
		{"parent.qty", "parent.total"},
		{"parent.qty", "createdBy.passwordHash"},
		{"parent.qty", "parent.parent.parent.qty"},
		{"parent.qty", "parent.qty} + {qty"},
		{"children.qty", "parent.qty"},
	} {
		_, err := load(strings.Replace(doc, bad[0], bad[1], 1))
		issue, ok := ObjectChangeIssue(err)
		if !ok || issue.Object != "Item" || issue.Code != "invalid_expression" {
			t.Errorf("%v: %+v %v", bad, issue, err)
		}
	}
}

func TestOrdinaryFormulaDoesNotRetypeColumn(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Item.json": `{"fields":{
	  "qty":{"type":"integer","settings":{"formula":{"enabled":true,"expression":"1 + 1"}}},
	  "mirror":{"type":"expression","settings":{"expressionTemplate":{"source":"{qty}"}}}
	}}`}))
	if err != nil {
		t.Fatal(err)
	}
	rule, _ := c.Computation("Item", "qty")
	mirror, _ := c.Computation("Item", "mirror")
	if !rule.Stored || rule.Program.Result != "decimal" || mirror.Program.Result != "integer" {
		t.Fatal("the input column was retyped by its formula")
	}
}

func TestOrdinaryFormulaTargetValidation(t *testing.T) {
	for _, field := range []string{
		`"x":{"type":"short_text","settings":{"formula":{"enabled":true,"expression":"{x}"}}}`,
		`"x":{"type":"integer","settings":{"formula":{"enabled":true,"expression":"{y}"}}},
		 "y":{"type":"expression","settings":{"expressionTemplate":{"source":"{x}"}}}`,
		`"x":{"type":"short_text","settings":{"formula":{"enabled":true,"expression":"2 + 1"}}}`,
		`"x":{"type":"integer","settings":{"formula":{"enabled":true,"expression":"2"},"defaultValue":3}}`,
		`"x":{"type":"integer","settings":{"formula":{"enabled":true,"expression":"2"},"required":true}}`,
		`"x":{"type":"multi_email","settings":{"formula":{"enabled":true,"expression":"{name}"}}}`,
		`"x":{"type":"currency","settings":{"formula":{"enabled":true,"expression":"2"}}}`,
	} {
		if _, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Item.json": `{"fields":{` + field + `}}`})); err == nil {
			t.Errorf("accepted incompatible formula: %s", field)
		}
	}
}

func TestExpandedProgramLimit(t *testing.T) {
	load := func(stored string) error {
		fields := map[string]any{"a": map[string]string{"type": "integer"}}
		for key := 'b'; key <= 'p'; key++ {
			previous := "{" + string(key-1) + "}"
			fields[string(key)] = map[string]any{"type": "expression", "settings": map[string]any{
				"materialized": string(key) == stored, "expressionTemplate": map[string]string{"source": previous + " + " + previous},
			}}
		}
		raw, err := json.Marshal(map[string]any{"fields": fields})
		if err != nil {
			t.Fatal(err)
		}
		_, err = Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Item.json": string(raw)}))
		return err
	}
	if issue, ok := ObjectChangeIssue(load("")); !ok || issue.Code != "invalid_expression" {
		t.Fatal("unbounded virtual expansion", issue)
	}
	if err := load("h"); err != nil {
		t.Fatal(err)
	}
}

func TestCustomCalculationKinds(t *testing.T) {
	const doc = `{"fields":{
	  "qty":{"type":"integer"},
	  "parent":{"type":"relation"},
	  "children":{"type":"relation_many"},
	  "copy":{"type":"custom_copy","settings":{"materialized":true,"calculation":{"path":"parent.qty","mode":"copy_once"}}},
	  "sum":{"type":"custom_total","settings":{"calculation":{"path":"children.qty","aggregate":"sum"}}}
	},"relations":{"parent":{"targets":["Item"]},"children":{"targets":["Item"],"inverseOf":"parent"}}}`
	load := func(text string) (*Catalog, error) {
		return Load(resources.Factory(), sourceFiles(map[string]string{
			"definition/field-types/custom_copy.json":  `{"component":"lookup","attributes":[{"role":"value","kind":"result","storage":"derived","suffix":""}],"settings":{"calculation":{"kind":"lookupCalculation"},"materialized":{"kind":"boolean"}}}`,
			"definition/field-types/custom_total.json": `{"component":"rollup","attributes":[{"role":"value","kind":"result","storage":"derived","suffix":""}],"settings":{"calculation":{"kind":"rollupCalculation"}}}`,
			"definition/objects/Item.json":             text,
		}))
	}
	c, err := load(doc)
	if err != nil {
		t.Fatal(err)
	}
	copy, ok := c.Computation("Item", "copy")
	if !ok || copy.Mode != "copy_once" || !copy.Stored || copy.SettingKind != LookupCalculation {
		t.Fatal(copy)
	}
	total, ok := c.Computation("Item", "sum")
	if !ok || total.Program.Result != "decimal" || total.SettingKind != RollupCalculation {
		t.Fatal(total)
	}
	if _, err := load(strings.Replace(doc, "children.qty", "parent.qty", 1)); err == nil {
		t.Fatal("rollup accepted a scalar path")
	}
}

func TestExpressionCurrencyBinding(t *testing.T) {
	const doc = `{"fields":{
 "cash":{"type":"currency","settings":{"currency":"USD"}},
 "cost":{"type":"currency","settings":{"currency":"EUR"}},
 "fee":{"type":"currency","settings":{"currency":"USD"}},
 "adjusted":{"type":"expression","settings":{"expressionTemplate":{"source":"ROUND({cashValue} * 0.9, 2)"}}},
 "total":{"type":"expression","settings":{"expressionTemplate":{"source":"SOURCE"}}}
 }}`
	load := func(expr string) error {
		_, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Cost.json": strings.Replace(doc, "SOURCE", expr, 1)}))
		return err
	}
	for _, expr := range []string{"{adjusted} + {feeValue}", "{cashValue} / {feeValue} * {costValue}", "COUNT({cashValue},{costValue})", "{cashValue} USD, {costValue} EUR", "SAME_CURRENCY({cashCurrency},{costCurrency})"} {
		if err := load(expr); err != nil {
			t.Errorf("%s: %v", expr, err)
		}
	}
	for _, expr := range []string{"{cashValue} + {costValue}", "{adjusted} / {costValue}", "{feeValue} > {costValue}", "SUM({cashValue}, {costValue})", "IF({cashValue}>0,{adjusted},{costValue})"} {
		err := load(expr)
		issue, ok := ObjectChangeIssue(err)
		if !ok || issue.Code != "invalid_expression" || issue.Field != "total" || issue.Params["reason"] != "currency_mismatch" || issue.Params["node"] != "field" {
			t.Error(expr, issue, err)
		}
	}
	err := load("💰 {{ {cashCurrency} / 2 }}")
	issue, ok := ObjectChangeIssue(err)
	if !ok || issue.Params["start"] != 6 || issue.Params["end"] != 20 || issue.Params["node"] != "field" || issue.Params["actual"] != "text" || issue.Params["expected"] == nil {
		t.Error(issue, err)
	}
}

func TestCatalogExpressionHopLimit(t *testing.T) {
	const doc = `{"fields":{
		"price":{"type":"decimal"},
		"parent":{"type":"relation"},
		"children":{"type":"relation_many"},
		"cost":{"type":"lookup","settings":{"calculation":{"path":"parent.parent.parent.price"}}},
		"total":{"type":"rollup","settings":{"calculation":{"path":"parent.children.price","aggregate":"sum","filter":{"op":"gt","field":"parent.parent.price","value":10}}}}
	},"relations":{"parent":{"targets":["Item"]},"children":{"targets":["Item"],"inverseOf":"parent"}}}`
	files := sourceFiles(map[string]string{"definition/objects/Item.json": doc})
	load := func(maxHops int) (*Catalog, error) {
		return (Compiler{MaxHops: &maxHops}).LoadPublicationMessages(resources.Factory(), files, nil, nil, nil, nil, nil, nil, nil)
	}
	if _, err := load(3); err == nil {
		t.Fatal("rollup condition starts two links away")
	}
	c, err := load(4)
	if err != nil {
		t.Fatal(err)
	}
	if c.ManagerView().MaxHops != 4 {
		t.Fatal("manager lost the active limit")
	}
	for key, valid := range map[string]bool{
		"parent.parent.parent.parent.price":            true,
		"parent.parent.children.0.parent.price":        true,
		"parent.parent.parent.parent.parent.price":     false,
		"parent.parent.children.1.parent.parent.price": false,
		"parent.children.1.children.price":             false,
	} {
		if _, err := c.QueryPath("Item", key, false); (err == nil) != valid {
			t.Errorf("path %q: %v", key, err)
		}
	}
	if _, err := Load(resources.Factory(), files); err == nil {
		t.Fatal("one installation changed the default for another")
	}
}
