package postgres

import (
	"encoding/json"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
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
 "indexed":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{artists.0.name}"}}},
 "missing":{"type":"expression","settings":{"expressionTemplate":{"source":"{artists.2.name}"}}},
 "liveArtistNames":{"type":"expression","settings":{"expressionTemplate":{"source":"JOIN({artists.name}, \", \")"}}},
 "firstArtistName":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"FIRST({artists.name})"}}},
 "lastArtistName":{"type":"expression","settings":{"expressionTemplate":{"source":"LAST({artists.name})"}}},
 "firstArtistCreatedAt":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"MIN({artists.createdAt})"}}}
 },"relations":{"artists":{"targets":["Artist"],"inverseOf":"contacts"}}}`)},
		"definition/objects/Artist.json": {Data: []byte(`{"fields":{"contacts":{"type":"relation_many"},"manager":{"type":"relation"}},"relations":{"contacts":{"targets":["Contact"]},"manager":{"targets":["Contact"]}}}`)},
	})
	contact, err := repo.Create(ctx, p, "Contact", records.Change{Values: map[string]any{"name": "Contact"}})
	if err != nil {
		t.Fatal(err)
	}
	artists := make([]records.Row, 0, 2)
	for i, name := range []string{"A", "B"} {
		artist, err := repo.Create(ctx, p, "Artist", records.Change{ID: []string{"f0000000-0000-4000-8000-000000000001", "10000000-0000-4000-8000-000000000001"}[i], Values: map[string]any{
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
	if err != nil || contact.Values["artists"].([]any)[0].(map[string]any)["id"] != artists[0].ID || contact.Values["indexed"] != "A" || contact.Values["missing"] != nil || contact.Values["artistNames"] != "A, B" ||
		contact.Values["liveArtistNames"] != contact.Values["artistNames"] ||
		contact.Values["firstArtistName"] != "A" ||
		contact.Values["lastArtistName"] != "B" ||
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
	contact, err = repo.Update(ctx, p, "Contact", contact.ID, records.Change{Version: contact.Version, Values: map[string]any{"artists": []any{map[string]any{"id": artists[1].ID}, map[string]any{"id": artists[0].ID}}}})
	if err != nil {
		t.Fatal(err)
	}
	contact, err = repo.Get(ctx, p, "Contact", contact.ID)
	if err != nil || contact.Values["indexed"] != "B" || contact.Values["artistNames"] != "B, A" || contact.Values["liveArtistNames"] != "B, A" ||
		contact.Values["firstArtistName"] != "B" || contact.Values["lastArtistName"] != "A" ||
		contact.Values["artists"].([]any)[0].(map[string]any)["id"] != artists[1].ID {
		t.Fatalf("reordered: %v %#v", err, contact.Values)
	}
	if _, err = repo.Update(ctx, p, "Artist", artists[0].ID, records.Change{Version: artists[0].Version, Values: map[string]any{"managerId": contact.ID}}); err != nil {
		t.Fatal(err)
	}
	sourcePage, err := repo.Query(ctx, p, "Contact", records.Query{FilterText: "name = $source.artists.1.manager.name", Source: &records.QuerySource{Object: "Contact", ID: contact.ID}})
	if err != nil || len(sourcePage.Items) != 1 {
		t.Errorf("blank slots in a source projection: %v, %v", sourcePage.Items, err)
	}
	sourceResult, err := repo.Query(ctx, p, "Artist", records.Query{FilterText: "name = $source.artists.0.name", Source: &records.QuerySource{Object: "Contact", ID: contact.ID}})
	if err != nil || len(sourceResult.Items) != 1 || sourceResult.Items[0].ID != artists[1].ID {
		t.Errorf("index on a source projection: %v, %v", sourceResult.Items, err)
	}
	for _, filter := range []string{`{"field":"artists.0.name","op":"eq","value":"B"}`, `{"field":"artists.2.name","op":"isNull"}`, `{"expr":"LENGTH({artists.1.name})+1","op":"eq","value":"2"}`} {
		page, err := repo.Query(ctx, p, "Contact", records.Query{Filter: json.RawMessage(filter)})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != contact.ID {
			t.Errorf("indexed filter %s: %v %v", filter, page.Items, err)
		}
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

func TestInverseFKOrderSurvivesTrashAndReattachment(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{
 "parent":{"type":"relation"},"children":{"type":"relation_many"},
 "summary":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"JOIN({children.name}, \", \")"}}}
 },"relations":{"parent":{"targets":["Note"]},"children":{"targets":["Note"],"inverseOf":"parent"}}}`)}})
	create := func(name string, parent any) records.Row {
		t.Helper()
		row, err := repo.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": name, "parentId": parent}})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	owner := create("owner", nil)
	a, b, c := create("A", owner.ID), create("B", owner.ID), create("C", owner.ID)
	check := func(want string) records.Row {
		t.Helper()
		row, err := repo.Get(ctx, p, "Note", owner.ID)
		if err != nil || row.Values["summary"] != want {
			t.Fatalf("want %q got %v, %v", want, row.Values, err)
		}
		return row
	}
	check("A, B, C")
	if err := repo.Archive(ctx, p, "Note", b.ID, b.Version); err != nil {
		t.Fatal(err)
	}
	current := check("A, C")
	_, err := repo.Update(ctx, p, "Note", owner.ID, records.Change{Version: current.Version, Values: map[string]any{"children": []any{map[string]any{"id": c.ID}, map[string]any{"id": a.ID}}}})
	if err != nil {
		t.Fatal(err)
	}
	check("C, A")
	if _, err = repo.Restore(ctx, p, "Note", b.ID, b.Version+1); err != nil {
		t.Fatal(err)
	}
	current = check("C, B, A")
	for _, add := range []bool{false, true} {
		current, err = repo.ChangeLink(ctx, p, "Note", owner.ID, "children", records.Ref{Object: "Note", ID: c.ID}, add, current.Version)
		if err != nil {
			t.Fatal(err)
		}
	}
	check("B, A, C")
}

func TestRelationOrderIndependentEnds(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Song.json": {Data: []byte(`{"fields":{
 "artists":{"type":"relation_many"},
 "names":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"JOIN({artists.name}, \", \")"}}},
 "firstName":{"type":"expression","settings":{"expressionTemplate":{"source":"FIRST({artists.name})"}}},
 "lastName":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"LAST({artists.name})"}}},
 "firstPrice":{"type":"expression","settings":{"expressionTemplate":{"source":"{artists.0.price}"}}}
 },"relations":{"artists":{"targets":["Artist"],"inverseOf":"songs"}}}`)},
		"definition/objects/Artist.json": {Data: []byte(`{"fields":{
 "price":{"type":"decimal"},"songs":{"type":"relation_many"},
 "firstName":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"FIRST({songs.name})"}}},
 "lastName":{"type":"expression","settings":{"expressionTemplate":{"source":"LAST({songs.name})"}}},
 "names":{"type":"expression","settings":{"expressionTemplate":{"source":"JOIN({songs.name}, \", \")"}}}
 },"relations":{"songs":{"targets":["Song"]}}}`)},
	})
	a := fCreate(t, repo, p, "Artist", map[string]any{"name": "A", "price": "10"})
	b := fCreate(t, repo, p, "Artist", map[string]any{"name": "B", "price": "20"})
	pair := func(x, y records.Row) []any { return []any{map[string]any{"id": x.ID}, map[string]any{"id": y.ID}} }
	x := fCreate(t, repo, p, "Song", map[string]any{"name": "X", "artists": pair(a, b)})
	y := fCreate(t, repo, p, "Song", map[string]any{"name": "Y", "artists": pair(a, b)})
	read := func(object, id string) records.Row {
		t.Helper()
		row, err := repo.Get(ctx, p, object, id)
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	update := func(object, id string, values map[string]any) {
		t.Helper()
		if _, err := repo.Update(ctx, p, object, id, records.Change{Version: read(object, id).Version, Values: values}); err != nil {
			t.Fatal(err)
		}
	}
	check := func(artists, price, songs string) {
		t.Helper()
		song, artist := read("Song", x.ID), read("Artist", a.ID)
		for _, tc := range []struct {
			object string
			row    records.Row
			names  string
		}{{"Song", song, artists}, {"Artist", artist, songs}} {
			draft, err := repo.ProjectDraft(ctx, p, records.Node{Object: tc.object, ID: tc.row.ID, Version: tc.row.Version}, nil, nil)
			if err != nil || len(draft.Preview) != 1 {
				t.Fatal(err, draft)
			}
			first, last, _ := strings.Cut(tc.names, ", ")
			for _, values := range []map[string]any{tc.row.Values, draft.Preview[0].Values} {
				if values["firstName"] != first || values["lastName"] != last || values["names"] != tc.names {
					t.Errorf("want %s for %s, got %v", tc.names, tc.object, values)
				}
			}
		}
		if song.Values["firstPrice"] != price {
			t.Fatalf("want %s/%s/%s, got %v/%v/%v", artists, price, songs, song.Values["names"], song.Values["firstPrice"], artist.Values["names"])
		}
	}
	check("A, B", "10", "X, Y")
	update("Artist", b.ID, map[string]any{"price": "25"})
	check("A, B", "10", "X, Y")
	update("Song", x.ID, map[string]any{"artists": pair(b, a)})
	check("B, A", "25", "X, Y")
	update("Artist", a.ID, map[string]any{"songs": pair(y, x)})
	check("B, A", "25", "Y, X")
	update("Artist", b.ID, map[string]any{"name": "C"})
	check("C, A", "25", "Y, X")
}
