package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

func TestLazyNumericFormulasInSQLAndDraft(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Cost.json": {Data: []byte(`{"fields":{
 "usd":{"type":"currency","settings":{"currency":"USD"}},
 "eur":{"type":"currency","settings":{"currency":"EUR"}},
 "units":{"type":"integer"},"cost":{"type":"decimal"},
 "safe":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"IF({units} > 0, {cost} / {units}, 0)"}}},
 "never":{"type":"expression","settings":{"expressionTemplate":{"source":"IF({units} >= 0, 5, 1 / 0)"}}},
 "label":{"type":"expression","settings":{"expressionTemplate":{"source":"Total {{ ROUND({safe}, 2) }}"}}}
 }}`)}})
	row := fCreate(t, repo, p, "Cost", map[string]any{"name": "free", "usdValue": "2", "usdCurrency": "USD", "eurValue": "4", "eurCurrency": "EUR", "cost": "0.1", "units": 0})
	if row.Values["safe"] != "0" || row.Values["never"] != "5" {
		t.Fatal(row.Values)
	}
	changed, err := repo.Update(ctx, p, "Cost", row.ID, records.Change{Version: row.Version, Values: map[string]any{"units": 3}})
	if err != nil || changed.Values["safe"] != "0.033333333333333333333333" || changed.Values["label"] != "Total 0.03" {
		t.Fatal(changed, err)
	}
	if _, err := repo.Query(ctx, p, "Cost", records.Query{Filter: []byte(`{"expr":"usdValue+eurValue","op":"gt","value":0}`)}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("currency mismatch", err)
	}
	for _, filter := range []string{
		`{"expr":"SAME_CURRENCY(usdCurrency, eurCurrency)","op":"eq","value":false}`,
		`{"expr":"IF(SAME_CURRENCY(usdCurrency, usdCurrency), usdValue, 1/0)","op":"eq","value":2}`,
		`{"expr":"IF(units = 3, cost / units, 1 / 0)","op":"eq","value":{"field":"safe"}}`,
		`{"expr":"IF(units != 3, cost / 0, -0.000000000000000000000001 / 2)","op":"eq","value":"-0.000000000000000000000001"}`,
		`{"expr":"(1/3)*3","op":"eq","value":"0.999999999999999999999999"}`,
	} {
		got, err := repo.Query(ctx, p, "Cost", records.Query{Filter: []byte(filter)})
		if err != nil || len(got.Items) != 1 {
			t.Error(filter, got, err)
		}
	}
	if _, err := repo.Query(ctx, p, "Cost", records.Query{Filter: []byte(`{"expr":"cost / 0","op":"eq","value":2}`)}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("untyped query failure", err)
	}
	var unused string
	err = pool.QueryRow(ctx, `SELECT mpcrm_records.decimal_divide(1, NULL)`).Scan(&unused)
	if !isDivisionByZero(err) {
		t.Fatal("null denominator allowed", err)
	}
	if _, err := repo.Create(ctx, p, "Cost", records.Change{Values: map[string]any{"name": "broken", "units": -1}}); err == nil {
		t.Fatal("division by zero accepted")
	}
	preview, err := repo.ProjectDraft(ctx, p, records.Node{ID: records.NewID(), Object: "Cost", Values: map[string]any{"name": "pending", "units": -1}}, nil, nil)
	if err != nil || len(preview.Issues) != 1 || preview.Issues[0].Code != "calculation_division_by_zero" {
		t.Fatal(preview, err)
	}
}
