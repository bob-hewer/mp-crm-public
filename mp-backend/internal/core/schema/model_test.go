package schema

import (
	"encoding/json"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func loadCatalog(t *testing.T, object string) *metadata.Catalog {
	t.Helper()
	var custom fstest.MapFS
	if object != "" {
		custom = fstest.MapFS{"definition/objects/Payment.json": {Data: []byte(object)}}
	}
	c, err := metadata.Load(resources.Factory(), custom)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

const payment = `{"fields":{"amount":{"type":"currency"},"payer":{"type":"parent"},"orders":{"type":"relation_many"},"kind":{"type":"short_text"}},"relations":{"payer":{"targets":["User","Payment"]},"orders":{"targets":["Payment"]}}}`

func TestProjectUsesTypedValuesAndReferenceTables(t *testing.T) {
	c := loadCatalog(t, payment)
	m, err := Project(c)
	if err != nil {
		t.Fatal(err)
	}
	table := ObjectTable("Payment")
	user := ObjectTable("User")
	cols := m.Tables[table]
	for k, v := range map[string]string{"amountValue": "numeric", "amountCurrency": "text", "createdAt": "timestamptz", "kind": "text", "payerId": "uuid"} {
		if got := cols[AttributeColumn(k)]; got != v {
			t.Errorf("%s = %s, want %s", k, got, v)
		}
	}
	for _, k := range []string{"payerName", "payerParentType", "ordersNames", "ordersIds"} {
		if _, ok := cols[AttributeColumn(k)]; ok {
			t.Errorf("unexpected duplicate storage %s", k)
		}
	}
	if m.References[table][AttributeColumn("createdById")] != user || m.References[table][AttributeColumn("payerId")] != IdentityTable {
		t.Fatal("incorrect reference target", m.References)
	}
	edge := RelationTable("Payment", "orders")
	if m.References[edge]["source_id"] != table || m.References[edge]["target_id"] != table {
		t.Fatal("invalid edge", m.References[edge])
	}
}
func TestTransitionProtectsPriorBindings(t *testing.T) {
	canonical := func(c *metadata.Catalog) []byte {
		b, err := json.Marshal(c.Definitions())
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	base := canonical(loadCatalog(t, ""))
	current := canonical(loadCatalog(t, payment))
	if err := CheckTransition(base, current); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{strings.Replace(payment, `"orders":{"type":"relation_many"},`, "", 1), strings.Replace(payment, "short_text", "long_text", 1), strings.Replace(payment, `["User","Payment"]`, `["User"]`, 1)} {
		if strings.Contains(bad, `"orders":{"targets"`) && !strings.Contains(bad, `"orders":{"type"`) {
			bad = strings.Replace(bad, `,"orders":{"targets":["Payment"]}`, "", 1)
		}
		if err := CheckTransition(current, canonical(loadCatalog(t, bad))); err == nil {
			t.Errorf("unsafe transition accepted %s", bad)
		}
	}
}
func TestNameBindingsAreStableAndBounded(t *testing.T) {
	if ObjectTable("MyCRM") == ObjectTable("MyCrm") || RelationTable("AB", "c") == RelationTable("A", "bC") {
		t.Fatal("distinct keys collided")
	}
	for _, s := range []string{ObjectTable(strings.Repeat("X", 62)), RelationTable(strings.Repeat("X", 60), strings.Repeat("a", 60)), AttributeColumn(strings.Repeat("u", 60) + "ParentType")} {
		if len(s) > 63 {
			t.Fatal(s)
		}
	}
}

func TestDeclaredCalculationHasNoStoredColumn(t *testing.T) {
	c := loadCatalog(t, `{"fields":{"summary":{"type":"lookup","settings":{"calculation":{"path":"createdBy.name","mode":"sync"}}}}}`)
	m, err := Project(c)
	if err != nil {
		t.Fatal(err)
	}
	if _, stored := m.Tables[ObjectTable("Payment")][AttributeColumn("summary")]; stored {
		t.Fatal("unresolved result materialized")
	}
}
