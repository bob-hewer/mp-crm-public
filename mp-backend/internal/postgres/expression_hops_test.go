package postgres

import (
	"encoding/json"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func TestExpressionHopLimitAfterRestart(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := recordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{"fields":{"parent":{"type":"relation"}},"relations":{"parent":{"targets":["Deal"]}}}`)}})
	db := &Service{sessionPool: pool}
	defs := repo.snapshot().Definitions()
	const filter = `{"field":"parent.parent.parent.parent.name","op":"eq","value":"Team"}`
	publish := func(limit int) *RecordRepository {
		t.Helper()
		c, err := (metadata.Compiler{MaxHops: &limit}).Compile(defs)
		if err != nil {
			t.Fatal(err)
		}
		if err = db.PublishCatalog(ctx, c, false); err != nil {
			t.Fatal(err)
		}
		return db.Records(func() *metadata.Catalog { return c })
	}
	check := func(configured, want int) {
		t.Helper()
		limit, err := db.ExpressionMaxHops(ctx, configured)
		if err != nil || limit != want {
			t.Fatal("expected", want, "got", limit, err)
		}
	}
	check(2, 2)
	repo = publish(4)
	view, err := repo.CreateView(ctx, admin, "Deal", records.ViewSpec{Name: "Linked", Scope: records.PersonalView, Filter: json.RawMessage(filter)})
	if err != nil {
		t.Fatal(err)
	}
	check(2, 4)
	check(5, 5)
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_data.publication_state SET definition =
		jsonb_set(definition::jsonb, '{objects,Deal,settings}', '{"allowManualCreate":false}')`); err != nil {
		t.Fatal(err)
	}
	check(2, 4)
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_data.publication_state SET definition =
		definition::jsonb #- '{objects,User}'`); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExpressionMaxHops(ctx, 2); err == nil {
		t.Fatal("invalid accepted catalog silently ignored")
	}
	if _, err = pool.Exec(ctx, "UPDATE mpcrm_data.publication_state SET definition=$1", defs); err != nil {
		t.Fatal(err)
	}
	if err = repo.DeleteView(ctx, admin, "Deal", view.ID, view.Version); err != nil {
		t.Fatal(err)
	}
	check(2, 2)
	deal := defs.Objects["Deal"]
	if deal.Settings == nil {
		deal.Settings = map[string]json.RawMessage{}
	}
	deal.Settings["preventDeleteWhen"] = json.RawMessage(`[` + filter + `]`)
	defs.Objects["Deal"] = deal
	publish(4)
	check(2, 4)
	delete(deal.Settings, "preventDeleteWhen")
	publish(4)
	check(2, 2)
	deal.Fields["children"] = metadata.Field{Type: "relation_many"}
	deal.Relations["children"] = metadata.Relation{Targets: []string{"Deal"}, InverseOf: "parent"}
	deal.Fields["count"] = metadata.Field{Type: "rollup", Settings: map[string]json.RawMessage{
		"calculation": json.RawMessage(`{"path":"parent.children","aggregate":"count","filter":{"field":"parent.parent.name","op":"eq","value":"example.org"}}`),
	}}
	publish(4)
	check(2, 4)
}
