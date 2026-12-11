package postgres

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

func TestQueryNumericExpressions(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{
 "fields":{"name":{"type":"short_text"},"qty":{"type":"integer"},"price":{"type":"decimal"},"parent":{"type":"relation"}},
 "relations":{"parent":{"targets":["Note"]}}}`)}})
	ctx := t.Context()
	create := func(values map[string]any) string {
		row, err := repo.Create(ctx, p, "Note", records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	parent := create(map[string]any{"name": "a", "qty": 3})
	child := create(map[string]any{"name": "b", "price": "0.1", "parentId": parent})
	for _, tc := range []struct{ raw, want string }{
		{`{"expr":"price * parent.qty","op":"eq","value":{"expr":"0.4 - 0.1"}}`, child},
		{`{"field":"qty","op":"gt","value":{"expr":"price + 2.9"}}`, parent},
		{`{"expr":"qty * 9007199254740991","op":"eq","value":"27021597764222973"}`, parent},
		{`{"expr":"qty","op":"eq","value":{"field":"price"}}`, ""},
		{`{"expr":"(qty - 1) * -2","op":"eq","value":-4}`, parent},
	} {
		raw := json.RawMessage(tc.raw)
		node, err := expressions.Parse(raw, "")
		if err != nil {
			t.Errorf("%s: %v", tc.raw, err)
			continue
		}
		page, err := repo.Query(ctx, p, "Note", records.Query{Filter: raw, IncludeTotal: true})
		if err != nil || page.Total == nil || *page.Total != int64(len(page.Items)) {
			t.Fatalf("%s: %+v %v", tc.raw, page, err)
		}
		for _, id := range []string{parent, child} {
			got, err := expressions.Evaluate(node, func(path string) (expressions.Value, error) {
				v := expressions.Value{Kind: "integer"}
				switch path {
				case "price":
					v.Kind = "decimal"
					if id == child {
						v.Data = "0.1"
					}
				case "qty":
					if id == parent {
						v.Data = 3
					}
				case "parent.qty":
					if id == child {
						v.Data = 3
					}
				default:
					t.Fatalf("unexpected path %s", path)
				}
				return v, nil
			})
			match := slices.ContainsFunc(page.Items, func(row records.Row) bool { return row.ID == id })
			if err != nil || match != (id == tc.want) || match != (got == expressions.True) {
				t.Errorf("%s row %s: SQL=%v Go=%v err=%v", tc.raw, id, match, got, err)
			}
		}
	}
	for _, raw := range []string{
		`{"expr":"name + 1","op":"eq","value":1}`,
		`{"field":"name","op":"eq","value":{"expr":"qty"}}`,
		`{"expr":"qty + 1","op":"eq","value":{"field":"name"}}`,
		`{"expr":"$source.qty * 2","op":"eq","value":1}`,
	} {
		if _, err := repo.Query(ctx, p, "Note", records.Query{Filter: json.RawMessage(raw)}); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("%s: %v", raw, err)
		}
	}
}
