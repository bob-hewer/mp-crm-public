package postgres

import (
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestImportPeersBeforeCreatingTablesMatchesStoredSearch(t *testing.T) {
	ctx := t.Context()
	f := schemaPlanFixture(t)
	objects := map[string]json.RawMessage{
		"Supplier": json.RawMessage(`{}`),
		"Account": json.RawMessage(`{
			"fields":{"amount":{"type":"decimal"},"email":{"type":"email"},"supplier":{"type":"relation"},
				"code":{"type":"short_text","settings":{"query":{"filter":false}}},
				"note":{"type":"short_text"},"lookup":{"type":"integer"}},
			"relations":{"supplier":{"targets":["Supplier"]}},
			"settings":{"indexes":{
				"fields":[{"field":"name","dedup":true,"unique":true},{"field":"email","dedup":true},{"field":"code","dedup":true},{"field":"note","dedup":true},{"field":"lookup"}],
				"groups":[{"fields":["supplier","amount"],"unique":true}]
			}}
		}`),
	}
	candidate, err := f.catalog.PreviewObjects(ctx, f.base, objects)
	if err != nil {
		t.Fatal(err)
	}
	supplier := records.Node{Object: "Supplier", ID: records.NewID(), Values: map[string]any{"name": "HQ"}}
	first := records.Node{Object: "Account", ID: records.NewID(), Values: map[string]any{
		"name": "Иван", "email": "a@example.test", "amount": "1.0", "supplierId": supplier.ID, "code": "code", "note": "  ", "lookup": 3,
	}}
	second := records.Node{Object: "Account", ID: records.NewID(), Values: map[string]any{
		"name": " ИВАН ", "email": " a@EXAMPLE.TEST ", "amount": "1.00", "supplierId": supplier.ID, "code": "code", "note": "  ", "lookup": 3,
	}}
	rows := []records.Node{first, supplier, second}
	if _, err := f.repo.ImportPeers(ctx, iam.Principal{SubjectID: records.NewID()}, f.base, candidate, rows); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("unauthorized peer comparison", err)
	}
	if _, err := f.repo.ImportPeers(ctx, f.actor, "stale", candidate, rows); !errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatal("stale comparison", err)
	}
	peers, err := f.repo.ImportPeers(ctx, f.actor, f.base, candidate, rows)
	if err != nil || len(peers) != 1 || len(peers[second.ID]) != 3 {
		t.Fatal(peers, err)
	}
	var missing bool
	if err := f.db.sessionPool.QueryRow(ctx, `SELECT to_regclass('mpcrm_data.obj_account') IS NULL AND to_regclass('mpcrm_data.obj_supplier') IS NULL`).Scan(&missing); err != nil || !missing {
		t.Fatal("comparison created candidate tables", err)
	}
	if _, err = f.catalog.SubmitAs(ctx, f.actor, f.base, objects); err != nil {
		t.Fatal(err)
	}
	for _, row := range []records.Node{supplier, first} {
		if _, err = f.repo.Create(ctx, f.actor, row.Object, records.Change{ID: row.ID, Values: row.Values}); err != nil {
			t.Fatal(err)
		}
	}
	normal, err := f.repo.Duplicates(ctx, f.actor, second.Object, second.Values, "")
	if err != nil {
		t.Fatal(err)
	}
	for i := range normal {
		normal[i].Version = 0
	}
	if !reflect.DeepEqual(peers[second.ID], normal) {
		t.Fatalf("peer comparison %+v differs from stored search %+v", peers, normal)
	}
}

func TestImportPeersBoundReasonsAndKeepSourceOrder(t *testing.T) {
	ctx := t.Context()
	f := schemaPlanFixture(t)
	c, err := f.catalog.PreviewObjects(ctx, f.base, map[string]json.RawMessage{"Contact": json.RawMessage(`{
		"fields":{"region":{"type":"integer"},"site":{"type":"integer"}},
		"settings":{"indexes":{"fields":[{"field":"name","unique":true,"dedup":true}],
			"groups":[{"fields":["region","site"],"unique":true}]}}
	}`)})
	if err != nil {
		t.Fatal(err)
	}
	rows := make([]records.Node, records.MaxRequestRecords)
	for i := range rows {
		rows[i] = records.Node{Object: "Contact", ID: records.NewID(), Values: map[string]any{"name": "Same", "region": 0, "site": nil}}
	}
	rows[0].ID = "ffffffff-ffff-4fff-8fff-ffffffffffff"
	reader, tr := costReader(t, f.repo, f.db.sessionPool)
	check := func(rows []records.Node) int64 {
		t.Helper()
		tr.n.Store(0)
		peers, err := reader.ImportPeers(ctx, f.actor, f.base, c, rows)
		if err != nil || len(peers) != len(rows)-1 || len(peers[rows[0].ID]) != 0 {
			t.Fatal("peer count", len(peers), err)
		}
		for _, row := range rows[1:] {
			matches := peers[row.ID]
			if len(matches) != 1 || matches[0].ID != rows[0].ID || !matches[0].Unique || matches[0].Version != 0 || !slices.Equal(matches[0].Fields, []string{"name"}) {
				t.Fatal("unexpected duplicate reason", row.ID, matches)
			}
		}
		t.Logf("%d source rows, %d peer matches, %d SQL calls", len(rows), len(peers), tr.n.Load())
		return tr.n.Load()
	}
	if small, full := check(rows[:2]), check(rows); small != full {
		t.Fatalf("SQL calls grew from %d to %d for the same object and keys", small, full)
	}
	if _, err := reader.ImportPeers(ctx, f.actor, f.base, c, append(rows, records.Node{Object: "Contact", ID: records.NewID()})); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("oversized comparison", err)
	}
}
