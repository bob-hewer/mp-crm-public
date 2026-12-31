package postgres

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

func TestCalculationDomain(t *testing.T) {
	ctx := t.Context()
	defs := func(detail string) fstest.MapFS {
		return fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(`{"fields":{"qty":{"type":"decimal"}` + detail + `}}`)}}
	}
	repo, _, p := aclRecordFixture(t, defs(""))
	quantity := strings.Repeat("9", 1000)
	row := fCreate(t, repo.RecordRepository, p, "Proposal", map[string]any{"name": "old", "qty": quantity})
	publish := func(stored bool) error {
		next, err := metadata.Load(resources.Factory(), defs(fmt.Sprintf(`,"total":{"type":"expression","settings":{"materialized":%t,"expressionTemplate":{"source":"{qty} * 2"}}}`, stored)))
		if err != nil {
			t.Fatal(err)
		}
		if err = repo.service.PublishCatalog(ctx, next, false); err != nil {
			return err
		}
		repo.catalog = next
		repo.service.PrepareRecordModel(next)
		return nil
	}
	err := publish(true)
	issue, ok := metadata.ObjectChangeIssue(err)
	if !errors.Is(err, metadata.ErrInvalidChange) || !ok || issue.Code != "calculation_overflow" || issue.Object != "Proposal" || issue.Path != "/fields/total/settings/expressionTemplate/source" {
		t.Fatalf("metadata rejection %+v: %v", issue, err)
	}
	before, err := repo.Get(ctx, p, "Proposal", row.ID)
	if err != nil || before.Values["qty"] != quantity {
		t.Fatalf("rejected publication affected row: %v", err)
	}
	if err = publish(false); err != nil {
		t.Fatal(err)
	}
	row, err = repo.Get(ctx, p, "Proposal", row.ID)
	_, present := row.Values["total"]
	if err != nil || present || row.Values["name"] != "old" || len(row.Warnings) != 1 || row.Warnings[0].Field != "total" || row.Warnings[0].Code != "calculation_overflow" {
		t.Fatalf("historical projection %+v %v", row, err)
	}
	row, err = repo.Update(ctx, p, "Proposal", row.ID, records.Change{Version: row.Version, Values: map[string]any{"qty": "1"}})
	if err != nil || row.Values["total"] != "2" {
		t.Fatal(row, err)
	}
	for _, stored := range []bool{false, true} {
		if stored {
			if err := publish(true); err != nil {
				t.Fatal(err)
			}
		}
		current, err := repo.Get(ctx, p, "Proposal", row.ID)
		if err != nil {
			t.Fatal(err)
		}
		_, err = repo.Update(ctx, p, "Proposal", row.ID, records.Change{Version: current.Version, Values: map[string]any{"qty": quantity, "name": "discard"}})
		issues := records.ValidationIssues(err)
		if len(issues) != 1 || issues[0].Code != "calculation_overflow" || issues[0].Field != "total" || len(issues[0].CausedBy) != 1 || issues[0].CausedBy[0].Field != "qty" || issues[0].CausedBy[0].Action != "update" {
			t.Fatalf("stored=%t %v %+v", stored, err, issues)
		}
		got, err := repo.Get(ctx, p, "Proposal", row.ID)
		if err != nil || got.Version != current.Version || got.Values["name"] != "old" || got.Values["qty"] != "1" {
			t.Fatal("failed to roll back", err)
		}
	}
}

func TestOrdinaryFormulaTargetCodecAndRollback(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(`{"fields":{
		"base":{"type":"decimal"},
		"qty":{"type":"integer","settings":{"formula":{"enabled":true,"expression":"{base} / 2"}}},
		"payment":{"type":"currency","settings":{"currency":"RUB","formula":{"enabled":true,"expression":"{base}"}}},
		"amount":{"type":"decimal","settings":{"formula":{"enabled":true,"expression":"{paymentValue}"}}},
		"code":{"type":"short_text","settings":{"formula":{"enabled":true,"expression":"{paymentCurrency}"}}},
		"source":{"type":"short_text"},
		"recipient":{"type":"email","settings":{"formula":{"enabled":true,"expression":"{source}"}}},
		"display":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"Send to {recipient}"}}},
		"manual":{"type":"short_text","settings":{"formula":{"enabled":false,"expression":"{source}"}}}
	}}`)}})
	type obj = map[string]any
	node := records.Node{Object: "Proposal", ID: records.NewID(), Values: obj{"name": "Sample", "base": "4", "source": "mail@EXAMPLE.ORG", "manual": "original"}}
	want := obj{"qty": int64(2), "paymentValue": "4", "paymentCurrency": "RUB", "amount": "4", "code": "RUB", "recipient": "mail@example.org", "display": "Send to mail@example.org"}
	check := func(values obj) {
		t.Helper()
		for key, value := range want {
			if got, ok := values[key]; !ok || value != got {
				t.Fatalf("want %s = %#v, got %+v", key, value, values)
			}
		}
	}
	projection, err := repo.ProjectDraft(ctx, p, node, nil, nil)
	if err != nil || len(projection.Preview) != 1 || len(projection.Issues) != 0 {
		t.Fatal(projection, err)
	}
	check(projection.Preview[0].Values)
	row, err := repo.Create(ctx, p, node.Object, records.Change{ID: node.ID, Values: node.Values})
	if err != nil || row.Values["manual"] != "original" {
		t.Fatal(row, err)
	}
	check(row.Values)
	for _, invalid := range []obj{{"base": "3"}, {"source": "invalid"}} {
		node.Values, node.Version = invalid, row.Version
		projection, err := repo.ProjectDraft(ctx, p, node, nil, nil)
		if err != nil || len(projection.Issues) == 0 || projection.Issues[0].Code != "calculation_failed" {
			t.Fatal("invalid draft", projection, err)
		}
		if _, err := repo.Update(ctx, p, node.Object, node.ID, records.Change{Version: row.Version, Values: invalid}); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("invalid formula assignment", err)
		}
		after, err := repo.Get(ctx, p, node.Object, node.ID)
		if err != nil || after.Version != row.Version || after.Values["base"] != "4" {
			t.Fatal("source changed", after, err)
		}
		check(after.Values)
	}
	row, err = repo.Update(ctx, p, node.Object, node.ID, records.Change{Version: row.Version, Values: obj{"base": nil}})
	if err != nil {
		t.Fatal(err)
	}
	// Arithmetic treats a missing numerator as zero. A direct reference
	// to a null amount clears both of the currency field's columns.
	want["qty"] = int64(0)
	for _, key := range []string{"paymentValue", "paymentCurrency", "amount", "code"} {
		want[key] = nil
	}
	check(row.Values)
}

func TestOrdinaryFormulaPublication(t *testing.T) {
	ctx := t.Context()
	defs := func(source string) fstest.MapFS {
		return fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(fmt.Sprintf(`{"fields":{
		 "units":{"type":"integer"},
		 "qty":{"type":"integer","settings":{"formula":{"enabled":%t,"expression":"%s"}}},
		 "copy":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{qty}"}}}
		}}`, source != "", source))}}
	}
	repo, _, p := aclRecordFixture(t, defs(""))
	row := fCreate(t, repo.RecordRepository, p, "Proposal", map[string]any{"name": "Sample", "units": 3, "qty": 9})
	publish := func(source string) error {
		next, err := metadata.Load(resources.Factory(), defs(source))
		if err != nil {
			t.Fatal(err)
		}
		if err := repo.service.PublishCatalog(ctx, next, false); err != nil {
			return err
		}
		repo.catalog = next
		repo.service.PrepareRecordModel(next)
		return nil
	}
	check := func(want int64) {
		t.Helper()
		got, err := repo.Get(ctx, p, "Proposal", row.ID)
		if err != nil || got.Values["qty"] != want || got.Values["copy"] != want {
			t.Fatalf("want %d, got %+v %v", want, got, err)
		}
	}
	check(9)
	if err := publish("{units} * 2"); err != nil {
		t.Fatal(err)
	}
	check(6)
	if err := publish("{units} / 2"); err != nil {
		issue, ok := metadata.ObjectChangeIssue(err)
		if !ok || issue.Path != "/fields/qty/settings/formula/expression" || issue.Code != "calculation_failed" {
			t.Fatal(issue, err)
		}
	} else {
		t.Fatal("fractional integer formula published")
	}
	check(6)
	if err := publish(""); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Update(ctx, p, "Proposal", row.ID, records.Change{Version: row.Version, Values: map[string]any{"qty": 7}}); err != nil {
		t.Fatal(err)
	}
	check(7)
}

func TestFilteredRollupPublication(t *testing.T) {
	ctx := t.Context()
	defs := func(filter string) fstest.MapFS {
		return fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(`{"fields":{
		  "qty":{"type":"integer"},"items":{"type":"relation_many"},"assignee":{"type":"relation"},
		  "total":{"type":"rollup","settings":{"materialized":true,"calculation":{"path":"items","aggregate":"count",
		    "filter":` + filter + `}}},
		  "unassigned":{"type":"rollup","settings":{"calculation":{"path":"items","aggregate":"count",
		    "filter":{"op":"isNull","field":"assignee"}}}},
		  "display":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{total} + 1"}}}
		},"relations":{"items":{"targets":["Proposal"]},"assignee":{"targets":["User"]}}}`)}}
	}
	repo, _, p := aclRecordFixture(t, defs(`{"op":"gte","field":"qty","value":2}`))
	item := fCreate(t, repo.RecordRepository, p, "Proposal", map[string]any{"name": "item", "qty": 2})
	owner := fCreate(t, repo.RecordRepository, p, "Proposal", map[string]any{"name": "owner", "items": []any{map[string]any{"id": item.ID}}})
	check := func(total, display string) {
		t.Helper()
		row, err := repo.Get(ctx, p, "Proposal", owner.ID)
		if err != nil || row.Values["total"] != total || row.Values["display"] != display {
			t.Fatal("wrong stored result or descendant", row, err)
		}
	}
	check("1", "2")
	publish := func(value string) error {
		next, err := metadata.Load(resources.Factory(), defs(value))
		if err != nil {
			t.Fatal(err)
		}
		if err = repo.service.PublishCatalog(ctx, next, false); err != nil {
			return err
		}
		repo.catalog = next
		repo.service.PrepareRecordModel(next)
		return nil
	}
	if err := publish(`{"op":"gte","field":"qty","value":3}`); err != nil {
		t.Fatal(err)
	}
	check("0", "1")
	err := publish(`{"op":"gte","field":"qty","value":"wrong type"}`)
	issue, ok := metadata.ObjectChangeIssue(err)
	if !errors.Is(err, metadata.ErrInvalidChange) || !ok || issue.Code != "invalid_condition" || issue.Path != "/fields/total/settings/calculation/filter" {
		t.Fatalf("invalid rollup publication %+v: %v", issue, err)
	}
	check("0", "1")
	has := fmt.Sprintf(`{"op":"has","field":"assignee","value":%q}`, p.SubjectID)
	if err := publish(has); err != nil {
		t.Fatal(err)
	}
	assign := func(id any, total, unassigned string) {
		t.Helper()
		parent, err := repo.Get(ctx, p, "Proposal", owner.ID)
		if err != nil {
			t.Fatal(err)
		}
		root := records.Node{Object: "Proposal", ID: owner.ID, Version: parent.Version}
		edit := records.Node{Object: "Proposal", ID: item.ID, Version: item.Version, Values: map[string]any{"assigneeId": id}}
		preview, err := repo.ProjectDraft(ctx, p, root, []records.Node{edit}, nil)
		if err != nil || len(preview.Preview) == 0 || preview.Preview[0].Values["total"] != total || preview.Preview[0].Values["unassigned"] != unassigned {
			t.Fatal("wrong draft relation filter", preview, err)
		}
		item, err = repo.Update(ctx, p, edit.Object, edit.ID, records.Change{Version: edit.Version, Values: edit.Values})
		if err != nil {
			t.Fatal(err)
		}
		row, err := repo.Get(ctx, p, root.Object, root.ID)
		if err != nil || row.Values["total"] != total || row.Values["unassigned"] != unassigned {
			t.Fatal("wrong stored or virtual relation filter", row, err)
		}
	}
	assign(p.SubjectID, "1", "0")
	assign(nil, "0", "1")
	if err := publish(`{"op":"not","args":[` + has + `]}`); err != nil {
		t.Fatal(err)
	}
	check("1", "2")
}

func TestCalculationScaleAtVirtualBoundary(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(`{"fields":{
 "price":{"type":"decimal"},
 "total":{"type":"expression","settings":{"expressionTemplate":{"source":"{price} * 2"}}},
 "virtualCopy":{"type":"expression","settings":{"expressionTemplate":{"source":"{total}"}}},
 "storedCopy":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{total}"}}},
 "direct":{"type":"expression","settings":{"expressionTemplate":{"source":"{price}"}}}
 }}`)}})
	row := fCreate(t, repo, p, "Proposal", map[string]any{"name": "test", "price": "5.250"})
	for key, want := range map[string]string{"price": "5.250", "direct": "5.250", "total": "10.5", "virtualCopy": "10.5", "storedCopy": "10.5"} {
		if row.Values[key] != want {
			t.Fatalf("%s=%v, want %s", key, row.Values[key], want)
		}
	}
}

type calculationTrace struct {
	countRecordQueries
	applied atomic.Int64
}

func (tr *calculationTrace) TraceQueryStart(ctx context.Context, conn *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	if strings.HasPrefix(d.SQL, "WITH v AS MATERIALIZED") {
		tr.applied.Add(1)
	}
	return tr.countRecordQueries.TraceQueryStart(ctx, conn, d)
}

func TestCalculationInvalidation(t *testing.T) {
	ctx := t.Context()
	files := func(label, multiplier string) fstest.MapFS {
		return fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(fmt.Sprintf(`{"fields":{
   "qty":{"type":"integer","settings":{"label":"%s"}},
   "caption":{"type":"expression","settings":{"expressionTemplate":{"source":"Quantity {{ {qty} }}"}}},
   "large":{"type":"expression","settings":{"expressionTemplate":{"source":"{qty} > 2"}}},
   "cost":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{qty} * 2"}}},
   "net":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{cost} * %s"}}},
   "gross":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{net} * 2"}}}
  }}`, label, multiplier))}}
	}
	fixture := files("Initial", "2")
	repo, pool, p := recordFixture(t, fixture)
	row := fCreate(t, repo, p, "Deal", map[string]any{"name": "old", "qty": 3})
	cfg := pool.Config()
	tr := new(calculationTrace)
	cfg.ConnConfig.Tracer = tr
	measured, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer measured.Close()
	db := &Service{sessionPool: measured}
	writer := newACLFixture(db, repo.snapshot(), fixture)
	check := func(step string, want int64) {
		t.Helper()
		got := tr.applied.Swap(0)
		t.Logf("%s: %d calculation statements", step, got)
		if got != want {
			t.Fatalf("want %d", want)
		}
	}
	patch := func(key string, value any) {
		t.Helper()
		row, err = writer.Update(ctx, p, "Deal", row.ID, records.Change{Version: row.Version, Values: map[string]any{key: value}})
		if err != nil {
			t.Fatal(err)
		}
	}
	patch("name", "renamed")
	check("unrelated field", 0)
	patch("qty", 4)
	check("qty", 3)
	patch("qty", 4)
	check("unchanged first result", 1)
	publish := func(label, multiplier string) {
		t.Helper()
		next, err := metadata.Load(resources.Factory(), files(label, multiplier))
		if err != nil {
			t.Fatal(err)
		}
		if err = db.PublishCatalog(ctx, next, false); err != nil {
			t.Fatal(err)
		}
		writer.catalog = next
		db.PrepareRecordModel(next)
	}
	publish("New label", "2")
	check("label", 0)
	publish("New label", "3")
	check("net and descendants", 2)
	current, err := writer.Get(ctx, p, "Deal", row.ID)
	if err != nil || current.Values["gross"] != "48" {
		t.Fatal(current, err)
	}
}

func TestVirtualCalculationRejectsInvalidSourceChange(t *testing.T) {
	for _, tc := range []struct {
		name, source string
		want         any
		guarded      bool
	}{
		{"decimal", "{customer.amount} / {customer.units}", "3", false},
		{"comparison", "({customer.amount} / {customer.units}) > 1", true, false},
		{"template", "Ratio {{ {customer.amount} / {customer.units} }}", "Ratio 3", false},
		{"lazyNullable", "IF({customer.units} > 0, {customer.amount} / {customer.units} > 1, {fallback})", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			repo, _, p := recordFixture(t, fstest.MapFS{
				"definition/objects/Customer.json": {Data: []byte(`{"fields":{"amount":{"type":"decimal"},"units":{"type":"decimal"}}}`)},
				"definition/objects/Purchase.json": {Data: []byte(fmt.Sprintf(`{"fields":{
				 "customer":{"type":"relation"},"fallback":{"type":"boolean"},
				 "result":{"type":"expression","settings":{"expressionTemplate":{"source":%q}}}
				},"relations":{"customer":{"targets":["Customer"]}}}`, tc.source))},
			})
			customer := fCreate(t, repo, p, "Customer", map[string]any{"name": "C", "amount": "6", "units": "2"})
			purchase := fCreate(t, repo, p, "Purchase", map[string]any{"name": "P", "customerId": customer.ID})
			if purchase.Values["result"] != tc.want {
				t.Fatal(purchase.Values)
			}
			for _, units := range []any{"0", nil} {
				saved, err := repo.Update(ctx, p, "Customer", customer.ID, records.Change{
					Version: customer.Version, Values: map[string]any{"units": units},
				})
				want := tc.want
				if tc.guarded {
					if err != nil || saved.Version != customer.Version+1 || saved.Values["units"] != units {
						t.Fatalf("unselected division with units=%v: %+v %v", units, saved, err)
					}
					customer = saved
					want = nil
				} else if !errors.Is(err, records.ErrInvalid) {
					t.Errorf("expected rejection for units=%v, got %v", units, err)
				}
				source, err := repo.Get(ctx, p, "Customer", customer.ID)
				if err != nil || source.Version != customer.Version || source.Values["units"] != customer.Values["units"] {
					t.Errorf("source after units=%v: %+v %v", units, source, err)
				}
				dependent, err := repo.Get(ctx, p, "Purchase", purchase.ID)
				if v, ok := dependent.Values["result"]; err != nil || !ok || v != want || dependent.Version != purchase.Version {
					t.Fatalf("dependent after units=%v: %+v %v", units, dependent, err)
				}
			}
		})
	}
}

func TestVirtualDivisionHistoricalValues(t *testing.T) {
	ctx := t.Context()
	defs := func(detail string) fstest.MapFS {
		return fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(`{"fields":{"cost":{"type":"decimal"},"units":{"type":"decimal"}` + detail + `}}`)}}
	}
	repo, _, p := aclRecordFixture(t, defs(""))
	old := fCreate(t, repo.RecordRepository, p, "Proposal", map[string]any{"name": "old", "cost": "9", "units": "0"})
	good := fCreate(t, repo.RecordRepository, p, "Proposal", map[string]any{"name": "good", "cost": "8", "units": "4"})
	next, err := metadata.Load(resources.Factory(), defs(`,
		"ratio":{"type":"expression","settings":{"expressionTemplate":{"source":"{cost} / {units}"}}},
		"positive":{"type":"expression","settings":{"expressionTemplate":{"source":"{ratio} > 0"}}},
		"safe":{"type":"expression","settings":{"expressionTemplate":{"source":"IF({units} > 0, {cost} / {units}, 0)"}}}`))
	if err != nil {
		t.Fatal(err)
	}
	if err = repo.service.PublishCatalog(ctx, next, false); err != nil {
		t.Fatal(err)
	}
	repo.catalog = next
	repo.service.PrepareRecordModel(next)
	check := func(row records.Row) {
		t.Helper()
		if row.ID == good.ID {
			if row.Values["ratio"] != "2" || row.Values["positive"] != true || len(row.Warnings) != 0 {
				t.Fatal("valid row", row)
			}
			return
		}
		if row.ID != old.ID || row.Values["name"] != "old" || row.Values["safe"] != "0" || len(row.Warnings) != 2 {
			t.Fatal("historical projection", row)
		}
		for _, issue := range row.Warnings {
			if _, found := row.Values[issue.Field]; found || issue.Code != "calculation_division_by_zero" || issue.Severity != "warning" || (issue.Field != "ratio" && issue.Field != "positive") {
				t.Fatal(row)
			}
		}
	}
	page, err := repo.Query(ctx, p, "Proposal", records.Query{Fields: []string{"name", "ratio", "positive", "safe"}})
	if err != nil || len(page.Items) != 2 {
		t.Fatal(page, err)
	}
	for _, row := range page.Items {
		check(row)
	}
	row, err := repo.Get(ctx, p, "Proposal", old.ID)
	if err != nil {
		t.Fatal(err)
	}
	check(row)
	row, err = repo.Update(ctx, p, "Proposal", old.ID, records.Change{Version: old.Version, Values: map[string]any{"units": "3"}})
	if err != nil || row.Values["ratio"] != "3" || row.Values["positive"] != true || len(row.Warnings) != 0 {
		t.Fatal("repair", row, err)
	}
}
