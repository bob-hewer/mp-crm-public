package postgres

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func TestTypedQuery(t *testing.T) {
	ctx := t.Context()
	repo, _, actor := recordFixture(t, fstest.MapFS{
		"definition/objects/Batch.json": {Data: []byte(`{"fields":{
 "items":{"type":"relation_many"},
 "owner":{"type":"parent"},
 "members":{"type":"parent_many"},
 "caption":{"type":"expression","settings":{"expressionTemplate":{"source":"Batch {name}"}}},
 "latest":{"type":"rollup","settings":{"calculation":{"path":"items.due","aggregate":"max"}}},
 "initial":{"type":"rollup","settings":{"materialized":true,"calculation":{"path":"items.due","aggregate":"min"}}}
 },"relations":{"items":{"targets":["Item"]},"owner":{"targets":["Batch","Item"]},"members":{"targets":["Batch","Item"]}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{"fields":{
 "due":{"type":"date"},
 "level":{"type":"integer"},
 "caption":{"type":"expression","settings":{"expressionTemplate":{"source":"Item {name}"}}}
 }}`)},
	})
	makeRow := func(object string, values map[string]any) string {
		t.Helper()
		row, err := repo.Create(ctx, actor, object, records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	one := makeRow("Item", map[string]any{"name": "red", "level": 4, "due": "2026-01-01"})
	two := makeRow("Item", map[string]any{"name": "blue", "level": 1, "due": "2026-02-01"})
	z := makeRow("Batch", map[string]any{"name": "Z"})
	a := makeRow("Batch", map[string]any{"name": "A", "ownerId": one, "ownerParentType": "Item", "items": []any{map[string]any{"id": one}, map[string]any{"id": two}},
		"members": []any{map[string]any{"id": one, "parentType": "Item"}, map[string]any{"id": z, "parentType": "Batch"}}})
	makeRow("Batch", map[string]any{"name": "B", "ownerId": z, "ownerParentType": "Batch"})
	check := func(raw string, source *records.QuerySource) {
		t.Helper()
		q := records.Query{IncludeTotal: true, Fields: []string{"name"}, Source: source}
		if raw[0] == '{' {
			q.Filter = json.RawMessage(raw)
		} else {
			q.FilterText = raw
		}
		got, err := repo.Query(ctx, actor, "Batch", q)
		if err != nil || len(got.Items) != 1 || got.Items[0].ID != a || got.Total == nil || *got.Total != 1 {
			t.Errorf("%s: %+v %v", raw, got, err)
		}
	}
	for _, raw := range []string{
		`caption startsWith "Batch A"`,
		`latest = "2026-02-01" and initial = "2026-01-01"`,
		`items.caption contains "Item red"`,
		`{"expr":"MAX({items.due})","op":"eq","value":"2026-02-01"}`,
		`{"expr":"MIN({items.due})","op":"lt","value":{"expr":"MAX({items.due})"}}`,
		`{"expr":"{caption}","op":"contains","value":"h A"}`,
		`owner:Item.name = "red" and owner:Item.level = 4`,
		`owner:Item.caption = "Item red"`,
		`members:Item.caption contains "Item red"`,
		`members:Batch has "` + z + `"`,
		`owner:Item has "` + one + `"`,
		`not owner:Item isNull`,
		`not members:Batch isNull`,
		`not items.caption isNull`,
		`{"expr":"SUM({members:Item.level})","op":"eq","value":"4"}`,
	} {
		check(raw, nil)
	}
	source := &records.QuerySource{Object: "Batch", ID: a}
	check(`caption = $source.caption`, source)
	draftID := records.NewID()
	pending := records.NewID()
	draft := &records.QuerySource{Object: "Batch", ID: draftID, DraftRevision: 1, Draft: &records.DraftView{
		ID: draftID, Revision: 1,
		Values:  map[string]any{"name": "A", "items": []any{map[string]any{"id": one}, map[string]any{"id": pending}}},
		Related: []records.Node{{Object: "Item", ID: pending, Values: map[string]any{"name": "blue", "due": "2026-02-01"}}},
	}}
	check(`caption = $source.caption`, draft)
	check(`latest = $source.latest and initial = $source.initial`, draft)
	check(`items.caption contains "Item blue" and name = "A" and initial = $source.initial`, draft)
	check(`owner:Item.name = $source.owner:Item.name`, source)
	check(`owner:Item.name oneOf $source.members:Item.name`, source)
	for _, raw := range []string{`owner.name = "red"`, `owner:User.name = "red"`, `items:Item.name contains "red"`} {
		if _, err := repo.Query(ctx, actor, "Batch", records.Query{FilterText: raw}); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %s: %v", raw, err)
		}
	}
	q := records.Query{Sort: []records.QuerySort{{Field: "initial"}, {Field: "caption", Desc: true}}, Limit: 1}
	for _, expected := range []string{a, z} {
		got, err := repo.Query(ctx, actor, "Batch", q)
		if err != nil || len(got.Items) != 1 || got.Items[0].ID != expected || got.NextCursor == "" {
			t.Fatalf("%+v %v", got, err)
		}
		q.Cursor = got.NextCursor
	}
}

func TestQueryTupleMembersAndInverseUnique(t *testing.T) {
	ctx := t.Context()
	repo, _, actor := recordFixture(t, fstest.MapFS{
		"definition/field-types/lines.json": {Data: []byte(`{"collection":true,"attributes":[{"role":"unit","suffix":"Unit","kind":"text","storage":"column"},{"role":"count","suffix":"Count","kind":"integer","storage":"column"}]}`)},
		"definition/objects/Batch.json":     {Data: []byte(`{"fields":{"lines":{"type":"lines"},"summary":{"type":"relation"}},"relations":{"summary":{"targets":["Summary"],"inverseOf":"batch"}}}`)},
		"definition/objects/Summary.json":   {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"batch","unique":true}]}},"fields":{"batch":{"type":"relation"}},"relations":{"batch":{"targets":["Batch"]}}}`)},
	})
	batch, err := repo.Create(ctx, actor, "Batch", records.Change{Values: map[string]any{"name": "red", "lines": []any{map[string]any{"unit": "red", "count": 1}, map[string]any{"unit": "blue", "count": 2}}}})
	if err != nil {
		t.Fatal(err)
	}
	empty, err := repo.Create(ctx, actor, "Batch", records.Change{Values: map[string]any{"name": "green"}})
	if err != nil {
		t.Fatal(err)
	}
	_, err = repo.Create(ctx, actor, "Summary", records.Change{Values: map[string]any{"name": "size", "batchId": batch.ID}})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ raw, want string }{
		{`summary.name = "size"`, batch.ID},
		{`summary.name isNull`, empty.ID},
		{`summary isNull`, empty.ID},
		{`not summary isNull`, batch.ID},
		{`linesUnit isNull`, empty.ID},
		{`not linesCount isNull`, batch.ID},
		{`summary.batch.linesUnit contains "blue"`, batch.ID},
		{`linesUnit contains "red"`, batch.ID},
		{`linesCount notContains 2`, empty.ID},
		{`name oneOf linesUnit`, batch.ID},
		{`{"expr":"SUM({linesCount})","op":"eq","value":"3"}`, batch.ID},
		{`name oneOf $source.linesUnit`, batch.ID},
		{`summary.name = $source.summary.name`, batch.ID},
	} {
		q := records.Query{IncludeTotal: true}
		if strings.Contains(tc.raw, "$source") {
			q.Source = &records.QuerySource{Object: "Batch", ID: batch.ID}
		}
		if tc.raw[0] == '{' {
			q.Filter = json.RawMessage(tc.raw)
		} else {
			q.FilterText = tc.raw
		}
		page, err := repo.Query(ctx, actor, "Batch", q)
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != tc.want || *page.Total != 1 {
			t.Errorf("%s: %+v %v", tc.raw, page, err)
		}
	}
	err = repo.run(ctx, actor, func(tx *recordTx) error {
		if err := tx.allow("Batch", "read"); err != nil {
			return err
		}
		tx.decisions["Batch"] = metadata.RecordAccess{ObjectACL: metadata.ObjectACL{Grants: []metadata.RoleGrant{
			{Action: "read", Scope: "all", Fields: []string{"name", "lines"}, AttributeAccess: map[string]metadata.AccessLevel{"linesCount": metadata.AccessNone}},
		}}}
		q := records.Query{Limit: 2, Fields: []string{"name"}, Source: &records.QuerySource{Object: "Batch", ID: batch.ID}, FilterText: "name oneOf $source.linesUnit"}
		page, err := tx.queryPage("Batch", q)
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != batch.ID {
			t.Errorf("visible role in partial tuple: %+v %v", page, err)
		}
		q.FilterText = ""
		q.Filter = json.RawMessage(`{"expr":"SUM({$source.linesCount})","op":"eq","value":"3"}`)
		if _, err := tx.queryPage("Batch", q); !errors.Is(err, records.ErrForbidden) {
			t.Errorf("hidden role in partial tuple: %v", err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestQueryComputedPermissions(t *testing.T) {
	repo, _, actor := recordFixture(t, fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{"fields":{
 "price":{"type":"integer"},
 "total":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{price} * 2"}}},
 "display":{"type":"expression","settings":{"expressionTemplate":{"source":"Total {total}"}}},
 "source":{"type":"parent"}
 },"relations":{"source":{"targets":["Note","User"]}}}`)},
	})
	ctx := t.Context()
	for _, values := range []map[string]any{{"name": "x", "price": 3}, {"name": "y"}} {
		if _, err := repo.Create(ctx, actor, "Note", records.Change{Values: values}); err != nil {
			t.Fatal(err)
		}
	}
	err := repo.run(ctx, actor, func(tx *recordTx) error {
		if err := tx.allow("Note", "read"); err != nil {
			return err
		}
		tx.actor.SubjectID = records.NewID()
		tx.decisions["Note"] = metadata.RecordAccess{ObjectACL: metadata.ObjectACL{Grants: []metadata.RoleGrant{
			{Action: "read", Scope: "all", Fields: []string{"name", "total", "display", "source"}, AttributeAccess: map[string]metadata.AccessLevel{"sourceParentType": metadata.AccessNone}},
			{Action: "read", Scope: "own", Fields: []string{"price"}},
		}}}
		for cond, want := range map[string]int{"not total isNull": 2, "total isNull": 0, "total > 1": 1, `not (display contains "6")`: 1} {
			page, err := tx.queryPage("Note", records.Query{Limit: 2, Fields: []string{"name"}, FilterText: cond, IncludeTotal: true})
			if err != nil || page.Total == nil || *page.Total != int64(want) || len(page.Items) != want {
				t.Errorf("%s independent calculation: %+v %v", cond, page, err)
			}
		}
		page, err := tx.queryPage("Note", records.Query{Limit: 1, Fields: []string{"name"}, Sort: []records.QuerySort{{Field: "display"}, {Field: "total"}}})
		if err != nil {
			return err
		}
		var cursor queryCursor
		data, err := base64.RawURLEncoding.DecodeString(page.NextCursor)
		if err != nil || json.Unmarshal(data, &cursor) != nil || len(cursor.Values) != 2 || cursor.Values[0] == nil || cursor.Values[1] == nil || *cursor.Values[0] != "Total 0" || *cursor.Values[1] != "0" {
			t.Errorf("missing readable sort terms: %q, %v", data, err)
		}
		if _, err := tx.queryPage("Note", records.Query{Limit: 2, FilterText: "source:Note.name isNull"}); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("hidden target type: %v", err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestDraftSourcePreservesAndRecapturesLookup(t *testing.T) {
	ctx := t.Context()
	repo, _, actor := recordFixture(t, fstest.MapFS{
		"definition/objects/Customer.json": {Data: []byte(`{}`)},
		"definition/objects/Order.json": {Data: []byte(`{"fields":{"buyer":{"type":"relation"},
 "once":{"type":"lookup","settings":{"materialized":true,"calculation":{"path":"buyer.name","mode":"copy_once"}}},
 "copied":{"type":"lookup","settings":{"materialized":true,"calculation":{"path":"buyer.name","mode":"copy_on_relation_change"}}},
 "live":{"type":"lookup","settings":{"calculation":{"path":"buyer.name"}}}},
 "relations":{"buyer":{"targets":["Customer"]}}}`)},
		"definition/objects/Note.json": {Data: []byte(`{"fields":{"purchase":{"type":"relation"}},"relations":{"purchase":{"targets":["Order"]}}}`)},
	})
	makeRow := func(object string, values map[string]any) records.Row {
		t.Helper()
		row, err := repo.Create(ctx, actor, object, records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	first := makeRow("Customer", map[string]any{"name": "old"})
	next := makeRow("Customer", map[string]any{"name": "next"})
	old := makeRow("Customer", map[string]any{"name": "old"})
	order := makeRow("Order", map[string]any{"name": "order", "buyerId": first.ID})
	if _, err := repo.Update(ctx, actor, "Customer", first.ID, records.Change{Version: first.Version, Values: map[string]any{"name": "new"}}); err != nil {
		t.Fatal(err)
	}
	check := func(buyerID, field, expected string) {
		t.Helper()
		draftID := records.NewID()
		source := &records.QuerySource{Object: "Note", ID: draftID, DraftRevision: 1, Draft: &records.DraftView{
			ID: draftID, Revision: 1, Values: map[string]any{"name": "note", "purchaseId": order.ID},
			Related: []records.Node{{Object: "Order", ID: order.ID, Version: order.Version, Values: map[string]any{"buyerId": buyerID}}},
		}}
		page, err := repo.Query(ctx, actor, "Customer", records.Query{FilterText: "name = $source.purchase." + field, Source: source})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != expected {
			t.Fatalf("%s: %+v %v", field, page, err)
		}
	}
	check(first.ID, "copied", old.ID)
	check(first.ID, "live", first.ID)
	check(next.ID, "copied", next.ID)
	check(next.ID, "once", old.ID)
	saved, err := repo.Get(ctx, actor, "Order", order.ID)
	if err != nil || saved.Values["copied"] != "old" || saved.Values["buyerId"] != first.ID {
		t.Fatalf("draft modified source: %+v %v", saved, err)
	}
}
