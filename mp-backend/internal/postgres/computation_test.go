package postgres

import (
	"mpcrm/internal/core/records"
	"testing"
	"testing/fstest"
)

func TestComputedGraphLifecycle(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Customer.json": {Data: []byte(`{"fields":{
 "orders":{"type":"relation_many"},
 "total":{"type":"rollup","settings":{"materialized":true,"calculation":{"path":"orders.cost","aggregate":"sum"}}},
 "valid":{"type":"rollup","settings":{"materialized":true,"calculation":{"path":"orders.cost","aggregate":"sum",
  "filter":{"op":"and","args":[{"field":"qty","op":"gt","value":{"field":"minimum"}},
   {"op":"or","args":[{"field":"labels","op":"contains","value":"A'\\; --"},{"field":"customer.name","op":"oneOf","value":["B","C"]}]}]}}}},
 "matching":{"type":"rollup","settings":{"calculation":{"path":"orders","aggregate":"count","filter":{"op":"not","args":[{"field":"name","op":"endsWith","value":"p"}]}}}},
 "completed":{"type":"rollup","settings":{"materialized":true,"calculation":{"path":"orders","aggregate":"count","filter":{"field":"tasksChecked","op":"contains","value":true}}}},
 "untagged":{"type":"rollup","settings":{"calculation":{"path":"orders","aggregate":"count","filter":{"field":"labels","op":"isNull"}}}},
 "visibleCount":{"type":"expression","settings":{"expressionTemplate":{"source":"{matching} + 1"}}},
 "display":{"type":"expression","settings":{"expressionTemplate":{"source":"Total {{ {total} }}"}}}
 },"relations":{"orders":{"targets":["Purchase"],"inverseOf":"customer"}}}`)},
		"definition/objects/Purchase.json": {Data: []byte(`{"fields":{
 "customer":{"type":"relation"},
 "qty":{"type":"integer"},
 "minimum":{"type":"integer"},
 "labels":{"type":"string_array"},
 "tasks":{"type":"checklist"},
 "cost":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{qty} * 2"}}},
 "first":{"type":"lookup","settings":{"materialized":true,"calculation":{"path":"customer.name","mode":"copy_once"}}},
 "captured":{"type":"lookup","settings":{"materialized":true,"calculation":{"path":"customer.name","mode":"copy_on_relation_change"}}},
 "live":{"type":"lookup","settings":{"calculation":{"path":"customer.name","mode":"sync"}}}
 },"relations":{"customer":{"targets":["Customer"]}}}`)},
	})
	create := func(obj, name string, values map[string]any) records.Row {
		values["name"] = name
		r, err := repo.Create(ctx, p, obj, records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	check := func(obj, id string, want map[string]any) records.Row {
		r, err := repo.Get(ctx, p, obj, id)
		if err != nil {
			t.Fatal(err)
		}
		for k, v := range want {
			if got, ok := r.Values[k]; !ok || got != v {
				t.Fatalf("%s.%s want %v, got %#v", obj, k, v, r.Values)
			}
		}
		return r
	}
	update := func(obj, id string, v map[string]any) {
		row := check(obj, id, nil)
		if _, err := repo.Update(ctx, p, obj, id, records.Change{Version: row.Version, Values: v}); err != nil {
			t.Fatal(err)
		}
	}
	a := create("Customer", "A", map[string]any{})
	b := create("Customer", "B", map[string]any{})
	order := create("Purchase", "P", map[string]any{"customerId": a.ID, "qty": 3, "minimum": 3, "labels": []any{`A'\; --`}})
	if order.Values["cost"] != "6" {
		t.Fatal(order)
	}
	check("Customer", a.ID, map[string]any{"total": "6", "display": "Total 6", "valid": "0", "matching": "0", "visibleCount": "1"})
	update("Purchase", order.ID, map[string]any{"tasks": []any{map[string]any{"text": "Ready", "checked": true}}})
	check("Customer", a.ID, map[string]any{"completed": "1"})
	update("Purchase", order.ID, map[string]any{"minimum": 2, "name": "Included"})
	check("Customer", a.ID, map[string]any{"valid": "6", "matching": "1", "visibleCount": "2", "untagged": "0"})
	update("Purchase", order.ID, map[string]any{"labels": []any{}})
	check("Customer", a.ID, map[string]any{"valid": "0", "untagged": "1"})
	update("Customer", a.ID, map[string]any{"name": "C"})
	check("Customer", a.ID, map[string]any{"valid": "6"})
	update("Customer", a.ID, map[string]any{"name": "Renamed"})
	update("Purchase", order.ID, map[string]any{"qty": 4})
	check("Purchase", order.ID, map[string]any{"live": "Renamed", "first": "A", "captured": "A", "cost": "8"})
	check("Customer", a.ID, map[string]any{"total": "8", "valid": "0"})
	update("Purchase", order.ID, map[string]any{"customerId": b.ID})
	check("Purchase", order.ID, map[string]any{"live": "B", "first": "A", "captured": "B"})
	check("Customer", a.ID, map[string]any{"total": "0"})
	check("Customer", b.ID, map[string]any{"total": "8", "valid": "8"})
	update("Purchase", order.ID, map[string]any{"customerId": nil})
	check("Purchase", order.ID, map[string]any{"live": nil, "first": "A", "captured": nil})
	update("Purchase", order.ID, map[string]any{"customerId": a.ID})
	last := check("Purchase", order.ID, map[string]any{"captured": "Renamed", "first": "A"})
	if err := repo.Delete(ctx, p, "Purchase", order.ID, last.Version); err != nil {
		t.Fatal(err)
	}
	check("Customer", a.ID, map[string]any{"total": "0"})
}

func TestStoredJoinExpressionProjectsInLiveCard(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Contact.json": {Data: []byte(`{"fields":{
 "artists":{"type":"relation_many"},
 "artistNames":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"JOIN({artists.name}, \", \")"}}},
 "liveArtistNames":{"type":"expression","settings":{"expressionTemplate":{"source":"JOIN({artists.name}, \", \")"}}},
 "firstArtistName":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"FIRST({artists.name})"}}},
 "lastArtistName":{"type":"expression","settings":{"expressionTemplate":{"source":"LAST({artists.name})"}}},
 "firstArtistCreatedAt":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"MIN({artists.createdAt})"}}}
 },"relations":{"artists":{"targets":["Artist"],"inverseOf":"contacts"}}}`)},
		"definition/objects/Artist.json": {Data: []byte(`{"fields":{"contacts":{"type":"relation_many"}},"relations":{"contacts":{"targets":["Contact"]}}}`)},
	})
	contact, err := repo.Create(ctx, p, "Contact", records.Change{Values: map[string]any{"name": "Contact"}})
	if err != nil {
		t.Fatal(err)
	}
	artists := make([]records.Row, 0, 2)
	for _, name := range []string{"A", "B"} {
		artist, err := repo.Create(ctx, p, "Artist", records.Change{Values: map[string]any{
			"name": name, "contacts": []any{map[string]any{"id": contact.ID}},
		}})
		if err != nil {
			t.Fatal(err)
		}
		artists = append(artists, artist)
	}
	first := artists[0].Values["createdAt"].(string)
	if artists[1].Values["createdAt"].(string) < first {
		first = artists[1].Values["createdAt"].(string)
	}
	contact, err = repo.Get(ctx, p, "Contact", contact.ID)
	if err != nil || contact.Values["artistNames"] != "A, B" && contact.Values["artistNames"] != "B, A" ||
		contact.Values["liveArtistNames"] != contact.Values["artistNames"] ||
		(contact.Values["firstArtistName"] != "A" && contact.Values["firstArtistName"] != "B") ||
		(contact.Values["lastArtistName"] != "A" && contact.Values["lastArtistName"] != "B") ||
		contact.Values["firstArtistCreatedAt"] != first {
		t.Fatalf("stored collection formulas: %#v, %v", contact.Values, err)
	}
	state, err := repo.LiveState(ctx, p, records.Subscription{Object: "Contact", ID: contact.ID,
		Query: &records.Query{Fields: []string{"name", "artists", "artistNames", "liveArtistNames", "firstArtistName", "lastArtistName", "firstArtistCreatedAt"}}}, "", nil)
	if err != nil || state.Page == nil || len(state.Page.Items) != 1 {
		t.Fatalf("live card projection: %#v, %v", state.Page, err)
	}
	values := state.Page.Items[0].Values
	if values["artistNames"] != contact.Values["artistNames"] || values["liveArtistNames"] != contact.Values["liveArtistNames"] ||
		values["firstArtistName"] != contact.Values["firstArtistName"] || values["lastArtistName"] != contact.Values["lastArtistName"] ||
		values["firstArtistCreatedAt"] != first {
		t.Fatalf("live card formulas: %#v", values)
	}
}

func TestStoredLookupTwoHopCapture(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Account.json": {Data: []byte(`{"fields":{"company":{"type":"relation"},
 "frozen":{"type":"lookup","settings":{"materialized":true,"calculation":{"path":"company.region.caption","mode":"copy_on_relation_change"}}},
 "live":{"type":"lookup","settings":{"materialized":true,"calculation":{"path":"company.region.caption"}}}},
 "relations":{"company":{"targets":["Company"]}}}`)},
		"definition/objects/Company.json": {Data: []byte(`{"fields":{"region":{"type":"relation"}},"relations":{"region":{"targets":["Region"]}}}`)},
		"definition/objects/Region.json":  {Data: []byte(`{"fields":{"caption":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"Region {name}"}}}}}`)},
	})
	org, region := records.NewID(), records.NewID()
	row, err := repo.Create(ctx, p, "Account", records.Change{Values: map[string]any{"name": "Sample", "companyId": org}, Related: []records.Node{
		{Object: "Company", ID: org, Values: map[string]any{"name": "One", "regionId": region}},
		{Object: "Region", ID: region, Values: map[string]any{"name": "A"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	check := func(frozen, live string) {
		t.Helper()
		got, err := repo.Get(ctx, p, "Account", row.ID)
		if err != nil || got.Values["frozen"] != frozen || got.Values["live"] != live {
			t.Fatalf("%v %v", got, err)
		}
	}
	check("Region A", "Region A")
	change := func(object, id string, values map[string]any) {
		t.Helper()
		old, err := repo.Get(ctx, p, object, id)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := repo.Update(ctx, p, object, id, records.Change{Version: old.Version, Values: values}); err != nil {
			t.Fatal(err)
		}
	}
	change("Region", region, map[string]any{"name": "Renamed"})
	check("Region A", "Region Renamed")
	other, err := repo.Create(ctx, p, "Region", records.Change{Values: map[string]any{"name": "B"}})
	if err != nil {
		t.Fatal(err)
	}
	change("Company", org, map[string]any{"regionId": other.ID})
	check("Region B", "Region B")
}
