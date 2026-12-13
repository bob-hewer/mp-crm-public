package postgres

import (
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

func filterFixture(t *testing.T) *recordTx {
	t.Helper()
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"},"age":{"type":"integer"},"private":{"type":"short_text","settings":{"query":{"filter":false}}}}}`)}})
	if err != nil {
		t.Fatal(err)
	}
	return &recordTx{recordModel: newRecordModel(c), decisions: map[string]metadata.RecordAccess{"Note": {Admin: true}}}
}

func TestQueryFilterSharesTypedPredicate(t *testing.T) {
	tx := filterFixture(t)
	var a, b selection
	raw := json.RawMessage(`{"op":"and","args":[{"field":"name","op":"contains","value":"O'Reilly_%"},{"field":"age","op":"gte","value":-42}]}`)
	stmt, err := tx.queryFilter("Note", raw, "", &a)
	if err != nil {
		t.Fatal(err)
	}
	other, err := tx.queryFilter("Note", nil, `name contains "O'Reilly_%" and age >= -42`, &b)
	if err != nil || stmt != other || !reflect.DeepEqual(a, b) || strings.Contains(stmt, "Reilly") || len(a.args) != 2 {
		t.Fatal(stmt, a, other, b, err)
	}
	for _, bad := range []string{`age = true`, `age = 9007199254740992`, `age = 0 or true`, `age = 1; select 2`, `age = 1 // comment`, `age = 01`, `age = 1 AND`, `age = 1)`, `private = "x"`, `name = 1`, `missing isNull`, strings.Repeat("not ", 20) + "age = 0"} {
		if _, err := tx.queryFilter("Note", nil, bad, &a); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %q: %v", bad, err)
		}
	}
	for _, raw := range []string{`{}`, `null`, `{"op":"or","args":[]}`, `{"op":"not","args":[]}`, `{"op":"isNull","field":"age","value":null}`, `{"op":"isNull","field":"age","field":"age"}`} {
		if _, err := tx.queryFilter("Note", json.RawMessage(raw), "", &a); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %q: %v", raw, err)
		}
	}
}

func TestQueryFilterNotDoesNotInvertACL(t *testing.T) {
	tx := filterFixture(t)
	tx.decisions["Note"] = metadata.RecordAccess{ObjectACL: metadata.ObjectACL{Grants: []metadata.RoleGrant{
		{Action: "read", Scope: "all", Fields: []string{"name"}},
		{Action: "read", Scope: "own", Fields: []string{"age"}},
	}}}
	var a selection
	stmt, err := tx.queryFilter("Note", nil, `not (age isNull or age > 5)`, &a)
	if err != nil || !strings.Contains(stmt, "CASE WHEN") || !strings.Contains(stmt, "NOT") || !strings.Contains(stmt, attr("createdById")) {
		t.Fatal(stmt, err)
	}
}

func TestQueryFilterStoredValuesAndVisibleMembership(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{
 "fields":{"name":{"type":"short_text"},"age":{"type":"integer"},"active":{"type":"boolean"},
 "day":{"type":"date"},"price":{"type":"decimal"},"previous":{"type":"relation"},
 "children":{"type":"relation_many"},"tags":{"type":"relation_many"}},
 "relations":{"previous":{"targets":["Note"]},"children":{"targets":["Note"],"inverseOf":"previous"},"tags":{"targets":["Note"]}}
 }`)}})
	ctx := t.Context()
	a, err := repo.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": "first"}})
	if err != nil {
		t.Fatal(err)
	}
	b, err := repo.Create(ctx, p, "Note", records.Change{Values: map[string]any{
		"name": "Root_%ЁЖИК", "age": 42, "day": "2025-01-30", "price": "101.01", "active": true, "previousId": a.ID,
		"tags": []any{map[string]any{"id": a.ID}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ expr, want string }{
		{`age >= 42 and active = true and day < "2026-01-01" and price > "99.99"`, b.ID},
		{`name startsWith "root" and name contains "_%ёжик"`, b.ID},
		{`not age = 42`, a.ID},
		{`not (age = 41 or name = "Root_%ЁЖИК")`, a.ID},
		{`age = 42 and not name = "root_%ёжик"`, b.ID},
		{`age isNull or age > 42 and name = "first"`, a.ID},
		{`day < $context.today and createdAt <= $context.now and createdBy has $context.actor`, b.ID},
		{`previous has "` + a.ID + `"`, b.ID},
		{`children has "` + b.ID + `"`, a.ID},
		{`tags has "` + a.ID + `"`, b.ID},
	} {
		page, err := repo.Query(ctx, p, "Note", records.Query{FilterText: tc.expr, IncludeTotal: true, Fields: []string{"name"}})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != tc.want || page.Total == nil || *page.Total != 1 {
			t.Errorf("%s: got %+v, %v, want %s", tc.expr, page, err, tc.want)
		}
	}
	// Exercise both NULL and a stored number with a field grant restricted to
	// owned rows. No predicate polarity may distinguish those hidden values.
	err = repo.run(ctx, p, func(tx *recordTx) error {
		if err := tx.allow("Note", "read"); err != nil {
			return err
		}
		tx.actor.SubjectID = records.NewID()
		tx.decisions["Note"] = metadata.RecordAccess{ObjectACL: metadata.ObjectACL{Grants: []metadata.RoleGrant{
			{Action: "read", Scope: "all", Fields: []string{"name"}},
			{Action: "read", Scope: "own", Fields: []string{"age"}},
		}}}
		for _, raw := range []string{
			`{"op":"not","args":[{"expr":"age * 0","op":"eq","value":1}]}`,
			`{"expr":"0","op":"eq","value":{"expr":"age + 0"}}`,
		} {
			page, err := tx.queryPage("Note", records.Query{Filter: json.RawMessage(raw), IncludeTotal: true})
			if err != nil {
				return err
			}
			if page.Total == nil || *page.Total != 0 || len(page.Items) != 0 {
				t.Errorf("%s exposed hidden values: %+v", raw, page)
			}
		}
		for _, text := range []string{"age isNull", "not age isNull", "age = 42", "not age = 41"} {
			page, err := tx.queryPage("Note", records.Query{FilterText: text, IncludeTotal: true})
			if err != nil {
				return err
			}
			if page.Total == nil || *page.Total != 0 || len(page.Items) != 0 {
				t.Errorf("%s exposed hidden values: %+v", text, page)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestQueryRelatedOperands(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"rank":{"type":"integer"},"parent":{"type":"relation"}},"relations":{"parent":{"targets":["Note"]}}}`)}})
	ctx := t.Context()
	add := func(rank int64, parent string) string {
		t.Helper()
		v := map[string]any{"name": "Item", "rank": rank}
		if parent != "" {
			v["parentId"] = parent
		}
		row, err := repo.Create(ctx, p, "Note", records.Change{Values: v})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	root := add(3, "")
	middle := add(2, root)
	leaf := add(4, middle)
	for _, text := range []string{"rank > parent.parent.rank", "parent.rank < parent.parent.rank", "parent.parent.rank = 3 and parent.parent.name = name"} {
		page, err := repo.Query(ctx, p, "Note", records.Query{FilterText: text, Fields: []string{}, IncludeTotal: true})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != leaf || page.Total == nil || *page.Total != 1 {
			t.Errorf("%s: %+v %v", text, page, err)
		}
	}
	for _, text := range []string{"rank > parent.parent.parent.rank", "rank > parent.name", "rank > parent.bad"} {
		if _, err := repo.Query(ctx, p, "Note", records.Query{FilterText: text}); !errors.Is(err, records.ErrInvalid) {
			t.Error(text, err)
		}
	}
}

func TestRelatedConditionsShareNullAndAccessSemantics(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"rank":{"type":"integer"},"parent":{"type":"relation"}},"relations":{"parent":{"targets":["Note"]}}}`)}})
	ctx := t.Context()
	add := func(values map[string]any) string {
		t.Helper()
		row, err := repo.Create(ctx, admin, "Note", records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	parent := add(map[string]any{"name": "Target", "rank": 7})
	child := add(map[string]any{"name": "Child", "parentId": parent})
	// Both executors must agree when a missing path and a present value
	// are operands of the same expression.
	values := map[string]map[string]any{
		parent: {"rank": 7, "parent.rank": nil, "parent.parent.rank": nil},
		child:  {"rank": nil, "parent.rank": 7, "parent.parent.rank": nil},
	}
	for _, text := range []string{"rank != parent.rank", "not rank > parent.rank", "parent.rank = parent.parent.rank", "not parent.rank isNull", "rank < parent.rank or rank isNull"} {
		node, err := expressions.Parse(nil, text)
		if err != nil {
			t.Fatal(err)
		}
		page, err := repo.Query(ctx, admin, "Note", records.Query{FilterText: text})
		if err != nil {
			t.Fatal(err)
		}
		for id, data := range values {
			got, err := expressions.Evaluate(node, func(path string) (expressions.Value, error) {
				return expressions.Value{Kind: "integer", Data: data[path]}, nil
			})
			match := slices.ContainsFunc(page.Items, func(row records.Row) bool { return row.ID == id })
			if err != nil || match != (got == expressions.True) {
				t.Fatalf("%s, row %s: SQL=%v Go=%v err=%v", text, id, match, got, err)
			}
		}
	}
	// A visible link and hidden attribute must never be treated as an empty
	// target attribute. A genuinely absent link is an accessible null.
	err := repo.run(ctx, admin, func(tx *recordTx) error {
		if err := tx.allow("Note", "read"); err != nil {
			return err
		}
		tx.actor.SubjectID = records.NewID()
		tx.decisions["Note"] = metadata.RecordAccess{ObjectACL: metadata.ObjectACL{Grants: []metadata.RoleGrant{
			{Action: "read", Scope: "all", Fields: []string{"name", "parent"}},
			{Action: "read", Scope: "own", Fields: []string{"rank"}},
		}}}
		for _, text := range []string{"parent.rank isNull", "not parent.rank = 8"} {
			page, err := tx.queryPage("Note", records.Query{FilterText: text, Limit: 10, IncludeTotal: true})
			if err != nil {
				return err
			}
			if len(page.Items) != 1 || page.Items[0].ID != parent || *page.Total != 1 {
				t.Errorf("%s exposed hidden target: %+v", text, page)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
