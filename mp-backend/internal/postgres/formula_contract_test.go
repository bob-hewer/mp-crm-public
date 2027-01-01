package postgres

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/instance"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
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
		{"FIRST({labels})", nil}, {"LAST({labels})", nil}, {"JOIN({labels},{separator})", ""},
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
		{"ROUND(-2.345,2)", "-2.35"},
		{"IF(POWER(POWER(0.01,100),10)>0,1,0)", "1"},
		{"IF(1=1,3,POWER(POWER(0.01,100),100))", "3"},
		{"AND(1=2,POWER(POWER(0.01,100),100)>0)", false},
		{"POWER(POWER(0.0,100),100)", "0"},
		{"POWER(POWER(1.000,100),100)", "1"},
		{"TRIM({unicode})", "🚀é"},
		{"SUBSTRING({unicode},1,1)", "🚀"},
		{"LENGTH(TRIM({unicode}))", int64(3)},
		{"DATE_DIFF({old},{future})", int64(9467107200)},
		{"DATE_ADD({instant},{zero})", "2026-03-08T10:30:00Z"},
		{"DATE_ADD({instant},{upper})", nil},
		{"DATE_DIFF({instant},DATE_ADD({instant},{below}))", int64(9223372036)},
		{"DATE_DIFF({instant},DATE_ADD({instant},{above}))", int64(9223372037)},
		{"DATE_DIFF({day},{short})", int64(0)},
		{"DATE_DIFF({long},{day})", int64(1)},
		{"DATE_DIFF({day},{longer})", int64(2)},
		{"DATE_ADD({instant},{seconds})", "2343-01-27T04:16:40Z"},
		{"DATE_SUBTRACT({instant},{seconds})", "1709-04-18T16:43:20Z"},
		{"DATE_DIFF({instant},DATE_ADD({instant},{seconds}))", int64(10000000000)},
		{"DATE_DIFF({instant},DATE_SUBTRACT({instant},{seconds}))", int64(10000000000)},
		{"DATE_DIFF({instant},DATE_ADD({instant},{negative}))", int64(10000000000)},
		{"DATE_ADD({instant},{missing})", nil},
		{"DATE_SUBTRACT({instant},{limit})", nil},
		{"DATE_DIFF({instant},DATE_ADD({instant},{limit}))", nil},
		{"DATE_ADD({day},{limit})", nil},
		{"DATE_DIFF({day},{half})", int64(1)},
		{"DATE_DIFF({day},{exactHalf})", int64(1)},
		{"DATE_DIFF({exactHalf},{day})", int64(1)},
		{"DATE_SUBTRACT({firstDay},{oneDay})", nil},
		{"DATE_ADD({lastDay},{oneDay})", nil},
		{"DATE_DIFF({half},{day})", int64(1)},
		{"DATE_ADD({half},{seconds})", "2343-01-19T17:46:40.500001Z"},
		{"DATE_DIFF(NOW(),NOW())", int64(0)}, {"DATE_DIFF(TODAY(),TODAY())", int64(0)},
	}
	fields := map[string]any{}
	inputKinds := map[string]string{
		"firstDay": "date", "lastDay": "date", "oneDay": "integer", "exactHalf": "datetime",
		"labels": "string_array", "unicode": "short_text", "short": "datetime", "long": "datetime", "longer": "datetime", "old": "date", "future": "date",
		"zero": "integer", "upper": "integer", "below": "integer", "above": "integer",
		"instant": "datetime", "half": "datetime", "missing": "integer", "seconds": "integer", "negative": "integer", "limit": "integer",
		"part": "short_text", "unit": "short_text", "blank": "short_text", "separator": "short_text", "code": "short_text", "day": "date", "endDay": "date", "lines": "relation_many",
	}
	for key, kind := range inputKinds {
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
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	docs := map[string]json.RawMessage{
		"Order": definition,
		"Line":  json.RawMessage(`{"fields":{"unknown":{"type":"boolean"},"emptyText":{"type":"short_text"},"price":{"type":"decimal"},"active":{"type":"boolean"}}}`),
	}
	if _, err := f.catalog.SubmitAs(ctx, f.actor, f.base, docs); err != nil {
		t.Fatal(err)
	}
	repo, admin := f.repo, f.actor
	var refs []any
	for i, price := range []string{"10.25", "20.5"} {
		line, err := repo.Create(ctx, admin, "Line", records.Change{Values: map[string]any{"name": []string{"А", "Б"}[i], "price": price, "active": i == 0}})
		if err != nil {
			t.Fatal(err)
		}
		refs = append(refs, map[string]any{"id": line.ID})
	}
	root := records.Node{Object: "Order", ID: records.NewID(), Values: map[string]any{
		"firstDay": "0001-01-01", "lastDay": "9999-12-31", "oneDay": int64(86400), "exactHalf": "2026-03-01T00:00:00.5Z",
		"labels": []any{}, "unicode": " 🚀é ", "short": "2026-03-01T00:00:00.49Z", "long": "2026-02-28T23:59:59.1Z", "longer": "2026-03-01T00:00:01.7Z",
		"old": "2000-01-01", "future": "2300-01-01", "zero": int64(0), "upper": records.MaxSafeInteger, "above": int64(9223372037), "below": int64(9223372036),
		"instant": "2026-03-08T10:30:00Z", "half": "2026-03-01T03:00:00.500001+03:00", "seconds": int64(10000000000), "negative": int64(-10000000000), "limit": -records.MaxSafeInteger,
		"name": "Привет", "part": "ив", "separator": "-", "unit": "D", "code": "USD", "day": "2026-03-01", "endDay": "2026-03-02", "lines": refs,
	}}
	resolve := func(key string) (expressions.Value, error) {
		switch key {
		case "name":
			return expressions.Value{Kind: "text", Data: root.Values[key]}, nil
		case "labels":
			return expressions.Value{Kind: "text[]", Data: root.Values[key]}, nil
		case "lines.price":
			return expressions.Value{Kind: "decimal[]", Data: []any{"10.25", "20.5"}}, nil
		case "lines.0.price":
			return expressions.Value{Kind: "decimal", Data: "10.25"}, nil
		case "lines.name":
			return expressions.Value{Kind: "text[]", Data: []any{"А", "Б"}}, nil
		case "lines.active":
			return expressions.Value{Kind: "boolean[]", Data: []any{true, false}}, nil
		case "lines.unknown":
			return expressions.Value{Kind: "boolean[]", Data: []any{nil, nil}}, nil
		case "lines.emptyText":
			return expressions.Value{Kind: "text[]", Data: []any{nil, nil}}, nil
		}
		kind := inputKinds[key]
		if kind == "short_text" {
			kind = "text"
		}
		if kind == "" {
			return expressions.Value{}, records.ErrInvalid
		}
		return expressions.Value{Kind: kind, Data: root.Values[key]}, nil
	}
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
	checkFilters := func() {
		t.Helper()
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
			condition, err := expressions.Parse(raw, "")
			if err != nil {
				t.Fatal(string(raw), err)
			}
			truth, err := (expressions.Environment{Now: time.Now()}).Evaluate(condition, resolve)
			if err != nil || truth != expressions.True {
				t.Errorf("Go condition %s: %v, truth %v", raw, err, truth)
			}
			page, err := repo.Query(ctx, admin, root.Object, records.Query{Filter: raw, Fields: []string{"name"}})
			if err != nil || len(page.Items) != 1 {
				t.Errorf("filter %s: %v, matches %d", raw, err, len(page.Items))
			}
		}
	}
	checkFilters()
	// A new virtual result over a historical zero is diagnostic on reads.
	// Compare the addressed failure as well as the successful programs.
	fields["diagnostic"] = map[string]any{"type": "expression", "settings": map[string]any{"expressionTemplate": map[string]any{"source": "8 / {zero}"}}}
	docs["Order"], err = json.Marshal(map[string]any{"fields": fields, "relations": map[string]any{"lines": map[string]any{"targets": []string{"Line"}}}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.catalog.SubmitAs(ctx, admin, f.catalog.Snapshot().Digest(), docs); err != nil {
		t.Fatal(err)
	}
	checkGraph := func(stage string) {
		t.Helper()
		current, err := repo.Get(ctx, admin, root.Object, root.ID)
		if err != nil || len(current.Warnings) != 1 || current.Warnings[0].Code != "calculation_division_by_zero" || current.Warnings[0].Field != "diagnostic" {
			t.Fatal(stage, err, current.Warnings)
		}
		check(stage, current.Values)
		preview, err := repo.ProjectDraft(ctx, admin, records.Node{Object: root.Object, ID: root.ID, Version: current.Version}, nil, nil)
		if err != nil || len(preview.Preview) != 1 || len(preview.Issues) != 1 || preview.Issues[0].Code != "calculation_division_by_zero" || preview.Issues[0].Field != "diagnostic" {
			t.Fatal(stage, err, preview.Issues)
		}
		check(stage+" draft", preview.Preview[0].Values)
	}
	checkGraph("before upgrade")
	// The same persisted graph is read after upgrading the legacy source
	// files and then starting a fresh publisher from PostgreSQL alone.
	db := f.db
	start := func(directory string) *publication.Service {
		return publication.New(resources.Factory(), instance.NewFiles(directory, f.state), publication.Acceptance{
			Verify: db.VerifyCatalog, Apply: db.PublishCatalogExpected, RoleKeys: db.RoleKeys, PendingRoleKeys: db.PendingRoleKeys, Current: db.CatalogPublication, SourceFiles: db.CatalogSourceFiles,
			Layers: db.CatalogLayers, LegacyACL: db.LegacyRecordACL, FieldHasValues: db.FieldHasValues,
		}, db.PrepareRecordModel)
	}
	if err := start(f.dir).Publish(ctx); err != nil {
		t.Fatal(err)
	}
	restarted := start(t.TempDir())
	if err := restarted.LoadAccepted(ctx); err != nil {
		t.Fatal(err)
	}
	repo = db.Records(restarted.Snapshot)
	checkGraph("restart")
	checkFilters()
}

func TestFormulaContractIndexedFailure(t *testing.T) {
	ctx := t.Context()
	files := fstest.MapFS{
		"definition/objects/Line.json":  {Data: []byte(`{"fields":{"units":{"type":"integer"}}}`)},
		"definition/objects/Order.json": {Data: []byte(`{"fields":{"lines":{"type":"relation_many"}},"relations":{"lines":{"targets":["Line"]}}}`)},
	}
	repo, _, p := aclRecordFixture(t, files)
	a := fCreate(t, repo.RecordRepository, p, "Line", map[string]any{"name": "good", "units": 2})
	b := fCreate(t, repo.RecordRepository, p, "Line", map[string]any{"name": "bad", "units": 0})
	order := func(first, second records.Row) records.Row {
		return fCreate(t, repo.RecordRepository, p, "Order", map[string]any{"name": "order", "lines": []any{map[string]any{"id": first.ID}, map[string]any{"id": second.ID}}})
	}
	forward, backward := order(a, b), order(b, a)
	files["definition/objects/Line.json"].Data = []byte(`{"fields":{"units":{"type":"integer"},"ratio":{"type":"expression","settings":{"expressionTemplate":{"source":"8 / {units}"}}}}}`)
	files["definition/objects/Order.json"].Data = []byte(`{"fields":{"lines":{"type":"relation_many"},
 "first":{"type":"expression","settings":{"expressionTemplate":{"source":"{lines.0.ratio}"}}},
 "second":{"type":"expression","settings":{"expressionTemplate":{"source":"{lines.1.ratio}"}}},
 "missing":{"type":"expression","settings":{"expressionTemplate":{"source":"{lines.2.ratio}"}}},
 "total":{"type":"expression","settings":{"expressionTemplate":{"source":"SUM({lines.ratio})"}}}
 },"relations":{"lines":{"targets":["Line"]}}}`)
	next, err := metadata.Load(resources.Factory(), files)
	if err != nil {
		t.Fatal(err)
	}
	if err = repo.service.PublishCatalog(ctx, next, false); err != nil {
		t.Fatal(err)
	}
	repo.catalog = next
	repo.service.PrepareRecordModel(next)
	for _, tc := range []struct{ id, good, bad string }{{forward.ID, "first", "second"}, {backward.ID, "second", "first"}} {
		row, err := repo.Get(ctx, p, "Order", tc.id)
		if err != nil {
			t.Fatal(err)
		}
		draft, err := repo.ProjectDraft(ctx, p, records.Node{Object: "Order", ID: row.ID, Version: row.Version}, nil, nil)
		if err != nil || len(draft.Preview) != 1 || draft.Preview[0].Values[tc.good] != "4" || len(draft.Issues) != 2 {
			t.Errorf("draft %+v %v", draft, err)
		}
		for _, issue := range draft.Issues {
			if issue.Field != tc.bad && issue.Field != "total" || issue.Code != "calculation_division_by_zero" {
				t.Errorf("draft issue %+v", issue)
			}
		}
		warnings := map[string]string{}
		for _, w := range row.Warnings {
			warnings[w.Field] = w.Code
		}
		missing, ok := row.Values["missing"]
		if row.Values[tc.good] != "4" || !ok || missing != nil || len(warnings) != 2 || warnings[tc.bad] != "calculation_division_by_zero" || warnings["total"] != "calculation_division_by_zero" {
			t.Errorf("good=%s values=%v warnings=%v", tc.good, row.Values, warnings)
		}
	}
}

func TestFormulaContractPowerLimit(t *testing.T) {
	for _, source := range []string{
		"IF(POWER(POWER({base},100),100)>0,1,0)",
		"IF(POWER(POWER({base},100),100)>0,1,1/2)",
		"IF({base}>0,POWER(POWER({base},100),100),1/0)",
	} {
		t.Run(source, func(t *testing.T) { checkPowerLimit(t, source) })
	}
}

func checkPowerLimit(t *testing.T, source string) {
	ctx := t.Context()
	files := fstest.MapFS{"definition/objects/Cost.json": {Data: []byte(`{"fields":{"base":{"type":"decimal"}}}`)}}
	repo, _, p := aclRecordFixture(t, files)
	old := fCreate(t, repo.RecordRepository, p, "Cost", map[string]any{"name": "old", "base": "0.01"})
	for _, stored := range []bool{true, false} {
		files["definition/objects/Cost.json"].Data = []byte(fmt.Sprintf(`{"fields":{"base":{"type":"decimal"},"choice":{"type":"expression","settings":{"materialized":%t,"expressionTemplate":{"source":%q}}}}}`, stored, source))
		next, err := metadata.Load(resources.Factory(), files)
		if err != nil {
			t.Fatal(err)
		}
		err = repo.service.PublishCatalog(ctx, next, false)
		if stored {
			issue, ok := metadata.ObjectChangeIssue(err)
			if !ok || issue.Code != "calculation_overflow" || issue.Path != "/fields/choice/settings/expressionTemplate/source" {
				t.Fatal(issue, err)
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		repo.catalog = next
		repo.service.PrepareRecordModel(next)
	}
	row, err := repo.Get(ctx, p, "Cost", old.ID)
	if err != nil || len(row.Warnings) != 1 || row.Warnings[0].Code != "calculation_overflow" || row.Warnings[0].Field != "choice" || row.Values["choice"] != nil {
		t.Fatal(row, err)
	}
	root := records.Node{ID: records.NewID(), Object: "Cost", Values: map[string]any{"name": "draft", "base": "0.01"}}
	draft, err := repo.ProjectDraft(ctx, p, root, nil, nil)
	if err != nil || len(draft.Issues) != 1 || draft.Issues[0].Code != "calculation_overflow" || draft.Issues[0].Field != "choice" {
		t.Fatal(draft, err)
	}
	_, err = repo.Query(ctx, p, "Cost", records.Query{Filter: []byte(fmt.Sprintf(`{"expr":%q,"op":"eq","value":0}`, source))})
	issues := records.ValidationIssues(err)
	if !errors.Is(err, records.ErrInvalid) || len(issues) != 1 || issues[0].Path != "/filter" || issues[0].Code != "calculation_overflow" {
		t.Error("filter", err, issues)
	}
}
