package postgres

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/records"
)

// One example drives the Go draft, the stored and virtual SQL projections,
// and the typed filter. Use fields for text arguments in the filter grammar.
func TestFormulaContract(t *testing.T) {
	cases := []struct {
		source string
		want   any
	}{
		{"JOIN({lines.name},{separator})", "А-Б"},
		{"FIRST({lines.name})", "А"}, {"LAST({lines.name})", "Б"},
		{"ANY({lines.active})", true}, {"ALL({lines.active})", false},
		{"SUM({lines.price})", "30.75"}, {"AVG({lines.price})", "15.375"},
		{"MIN({lines.price})", "10.25"}, {"MAX({lines.price})", "20.5"},
		{"COUNT({lines.price})", "2"}, {"COUNT_DISTINCT({lines.price})", "2"},
		{"COUNTBLANK({lines.price})", "0"},
		{"COUNTBLANK({blank},CONCAT({blank}))", "1"},
		{"IS_EMPTY(CONCAT({blank}))", true}, {"IS_NULL(CONCAT({blank}))", false},
		{"ANY({lines.unknown})", false}, {"ALL({lines.unknown})", true},
		{"FIRST({lines.emptyText})", nil}, {"LAST({lines.emptyText})", nil},
		{"JOIN({lines.emptyText},{separator})", ""},
		{"SUBSTRING({name},0,1)", "П"}, {"SUBSTRING({name},1.5)", nil},
		{"MOD(1,0)", nil}, {"POWER(2,10)", "1024"}, {"POWER(2,{lines.0.price})", nil},
		{"SAME_CURRENCY({unit},{unit})", false}, {"SAME_CURRENCY({code},{blank})", nil},
		{"DATE_ADD({day},DURATION(0.5,{unit}))", nil},
		{"DURATION(3653,{unit})", nil},
		{"CONCAT({name},{blank},{unit})", "ПриветD"}, {"CONTAINS({name},{part})", true},
		{"TRIM({name})", "Привет"}, {"REPLACE({name},{part},{separator})", "Пр-ет"},
		{"LEFT({name},3)", "При"}, {"RIGHT({name},2)", "ет"}, {"LENGTH({name})", int64(6)},
		{"SUBSTRING({name},2,2)", "ив"},
		{"ABS(-2)", "2"}, {"CEIL(-1.2)", "-1"}, {"FLOOR(-1.2)", "-2"},
		{"ROUND(ABS(-2.345),2)", "2.35"}, {"POWER(1.23456789,7)", "4.37124189620885610010004822109262358637075660656881926429"},
		{"POWER(0,0)", "1"}, {"POWER(2,100)", "1267650600228229401496703205376"},
		{"POWER(2,101)", nil}, {"POWER(2,-1)", nil}, {"POWER(2,2.5)", nil}, {"MOD(-7,3)", "-1"},
		{"IF(1=1,1/3,1/0)", "0.333333333333333333333333"},
		{"AND(1=2,1/0>0)", false}, {"OR(1=1,1/0>0)", true}, {"NOT(1=2)", true},
		{"IS_NULL({blank})", true}, {"IS_EMPTY({blank})", true}, {"SAME_CURRENCY({code},{code})", true},
		{"DURATION(0.5,{unit})", int64(43200)}, {"DATE_DIFF({day},{endDay})", int64(86400)},
		{"DATE_ADD({day},DURATION(1,{unit}))", "2026-03-02"}, {"DATE_SUBTRACT({endDay},DURATION(1,{unit}))", "2026-03-01"},
		{"MIN({day},{endDay})", "2026-03-01"}, {"MAX({day},{endDay})", "2026-03-02"},
		{"DATE_DIFF(NOW(),NOW())", int64(0)}, {"DATE_DIFF(TODAY(),TODAY())", int64(0)},
	}
	fields := map[string]any{}
	for key, kind := range map[string]string{"part": "short_text", "unit": "short_text", "blank": "short_text", "separator": "short_text", "code": "short_text", "day": "date", "endDay": "date", "lines": "relation_many"} {
		fields[key] = map[string]any{"type": kind}
	}
	fields["total"] = map[string]any{"type": "decimal", "settings": map[string]any{"formula": map[string]any{"enabled": true, "expression": "SUM({lines.price})"}}}
	want := map[string]any{"total": "30.75"}
	covered := map[string]bool{}
	for i, tc := range cases {
		name, _, _ := strings.Cut(tc.source, "(")
		covered[name] = true
		clock := false
		for _, key := range []string{"NOW", "TODAY"} {
			if strings.Contains(tc.source, key+"()") {
				covered[key], clock = true, true
			}
		}
		for _, stored := range []bool{false, true} {
			if stored && clock {
				continue
			}
			key := fmt.Sprintf("result%d", i)
			if stored {
				key += "Stored"
			}
			fields[key] = map[string]any{"type": "expression", "settings": map[string]any{"materialized": stored, "expressionTemplate": map[string]any{"source": tc.source}}}
			want[key] = tc.want
		}
		if strings.HasSuffix(tc.source, "({lines.price})") && name != "COUNTBLANK" {
			key := fmt.Sprintf("rollup%d", i)
			fields[key] = map[string]any{"type": "rollup", "settings": map[string]any{"calculation": map[string]any{"path": "lines.price", "aggregate": strings.ToLower(name)}}}
			want[key] = tc.want
		}
	}
	for _, fn := range formula.Functions() {
		if !covered[fn.Name] {
			t.Errorf("missing contract example for %s", fn.Name)
		}
	}
	definition, err := json.Marshal(map[string]any{"fields": fields, "relations": map[string]any{"lines": map[string]any{"targets": []string{"Line"}}}})
	if err != nil {
		t.Fatal(err)
	}
	repo, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Order.json": {Data: definition},
		"definition/objects/Line.json":  {Data: []byte(`{"fields":{"unknown":{"type":"boolean"},"emptyText":{"type":"short_text"},"price":{"type":"decimal"},"active":{"type":"boolean"}}}`)},
	})
	ctx := t.Context()
	var refs []any
	for i, price := range []string{"10.25", "20.5"} {
		line, err := repo.Create(ctx, admin, "Line", records.Change{Values: map[string]any{"name": []string{"А", "Б"}[i], "price": price, "active": i == 0}})
		if err != nil {
			t.Fatal(err)
		}
		refs = append(refs, map[string]any{"id": line.ID})
	}
	root := records.Node{Object: "Order", ID: records.NewID(), Values: map[string]any{"name": "Привет", "part": "ив", "separator": "-", "unit": "D", "code": "USD", "day": "2026-03-01", "endDay": "2026-03-02", "lines": refs}}
	check := func(stage string, values map[string]any) {
		t.Helper()
		for key, expected := range want {
			if got, ok := values[key]; !ok || got != expected {
				t.Errorf("%s %s %v: got %#v present=%t want %#v", stage, key, fields[key], got, ok, expected)
			}
		}
	}
	draft, err := repo.ProjectDraft(ctx, admin, root, nil, nil)
	if err != nil || len(draft.Preview) == 0 {
		t.Fatal(err, draft.Issues)
	}
	check("draft", draft.Preview[0].Values)
	row, err := repo.Create(ctx, admin, root.Object, records.Change{ID: root.ID, Values: root.Values})
	if err != nil {
		t.Fatal(err)
	}
	check("saved", row.Values)
	first, err := repo.Get(ctx, admin, "Line", refs[0].(map[string]any)["id"].(string))
	if err != nil {
		t.Fatal(err)
	}
	for _, price := range []string{"11", "10.25"} {
		first, err = repo.Update(ctx, admin, "Line", first.ID, records.Change{Version: first.Version, Values: map[string]any{"price": price}})
		if err != nil {
			t.Fatal(err)
		}
		current, err := repo.Get(ctx, admin, root.Object, root.ID)
		if err != nil {
			t.Fatal(err)
		}
		if price == "11" {
			if current.Values["total"] != "31.5" {
				t.Fatal(current.Values["total"])
			}
		} else {
			check("recalculated", current.Values)
		}
	}
	for _, tc := range cases {
		predicate := map[string]any{"expr": tc.source, "op": "eq", "value": tc.want}
		if tc.want == nil {
			delete(predicate, "value")
			predicate["op"] = "isNull"
		}
		raw, err := json.Marshal(predicate)
		if err != nil {
			t.Fatal(err)
		}
		page, err := repo.Query(ctx, admin, root.Object, records.Query{Filter: raw, Fields: []string{"name"}})
		if err != nil || len(page.Items) != 1 {
			t.Errorf("filter %s: %v, matches %d", raw, err, len(page.Items))
		}
	}
}
