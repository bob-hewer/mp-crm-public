package postgres

import (
	"fmt"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

func TestComputationSQL(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{
 "fields":{
  "powerText":{"type":"expression","settings":{"expressionTemplate":{"source":"CONCAT(POWER(1.23456789, 7))"}}},
  "basePrice":{"type":"decimal"},
  "price":{"type":"decimal","settings":{"formula":{"enabled":true,"expression":"{basePrice}"}}},
  "received":{"type":"datetime"},
  "due":{"type":"date"},
  "conditionalLabel":{"type":"expression","settings":{"expressionTemplate":{"source":"{{{name} + IF(COUNT({parent.name}) > 0, \" ' \\\\ }} \" + {parent.name}, \"\")}}"}}},
  "missingLabel":{"type":"expression","settings":{"expressionTemplate":{"source":"{{{parent.name} + \"!\"}}"}}},
  "priceStats":{"type":"expression","settings":{"expressionTemplate":{"source":"{{ AVG({parent.price}, {parent.parent.price}, 0.125) }} / {{ COUNT_DISTINCT({parent.name}, {parent.parent.name}) }}"}}},
  "detail":{"type":"expression","settings":{"expressionTemplate":{"source":"{received} / {due} / {price} / {{ COUNT({parent.children}) }}"}}},
  "parentPrice":{"type":"lookup","settings":{"calculation":{"path":"parent.price"}}},
  "author":{"type":"lookup","settings":{"calculation":{"path":"createdBy.name"}}},
  "labels":{"type":"string_array"},
  "parent":{"type":"relation"},
  "children":{"type":"relation_many"},
  "markers":{"type":"relation_many"},
  "original":{"type":"lookup","settings":{"calculation":{"path":"parent.parent.name"}}},
  "net":{"type":"expression","settings":{"expressionTemplate":{"source":"ABS({price} * -2)"}}},
  "total":{"type":"rollup","settings":{"calculation":{"path":"children.net","aggregate":"sum"}}},
  "caption":{"type":"expression","settings":{"expressionTemplate":{"source":"A'\\; -- {{ ROUND({total} + SUM({markers.parent.price}), 2) }} / {{ COUNT_DISTINCT({labels}) }} / {{ COUNTBLANK({markers.parent.price}) }} / {{ COUNT({markers}) }}"}}}
 },
 "relations":{"parent":{"targets":["Note"]},"children":{"targets":["Note"],"inverseOf":"parent"},"markers":{"targets":["Note"]}}
 }`)}})
	add := func(values map[string]any) string {
		t.Helper()
		row, err := repo.Create(ctx, admin, "Note", records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	root := add(map[string]any{"name": "root", "basePrice": "14.125"})
	first := add(map[string]any{"name": "first", "parentId": root})
	card := add(map[string]any{
		"name": "card", "parentId": first,
		"received": "2026-02-11T12:00:00.123400+03:00", "due": "2026-03-01",
		"markers": []any{map[string]any{"id": first}, map[string]any{"id": root}},
		"labels":  []any{"a", "b"},
	})
	add(map[string]any{"name": "child", "basePrice": "-1.11", "parentId": card})
	check := func(key, id, want, wantState string) {
		t.Helper()
		sql, fingerprint, err := computationSQL(repo.snapshot(), "Note", key, "o")
		if err != nil {
			t.Fatal(err)
		}
		var value, state *string
		if err := pool.QueryRow(ctx, "SELECT ("+sql+")::text, ("+fingerprint+")::text FROM "+objectTable("Note")+" o WHERE o.id=$1", id).Scan(&value, &state); err != nil {
			t.Fatalf("%v\n%s\n%s", err, sql, fingerprint)
		}
		display := func(v *string) string {
			if v == nil {
				return "<null>"
			}
			return *v
		}
		if display(value) != want || display(state) != wantState {
			t.Fatalf("%s: got %q with state %q, want %q with state %q", key, display(value), display(state), want, wantState)
		}
	}
	check("powerText", card, "4.37124189620885610010004822109262358637075660656881926429", "<null>")
	check("priceStats", card, "7.125 / 2", "<null>")
	check("conditionalLabel", card, `card ' \ }} first`, "<null>")
	check("conditionalLabel", root, "root", "<null>")
	check("missingLabel", root, "<null>", "<null>")
	check("caption", card, `A'\; -- 16.35 / 2 / 1 / 2`, "<null>")
	check("detail", card, "2026-02-11T09:00:00.1234Z / 2026-03-01 /  / 1", "<null>")
	check("original", card, "root", fmt.Sprintf("[%q, %q]", first, root))
	check("original", first, "<null>", "<null>")
	check("parentPrice", card, "<null>", fmt.Sprintf("[%q]", first))
	check("author", card, "recordadmin", fmt.Sprintf("[%q]", admin.SubjectID))
}

func TestClockProjection(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{
 "stamp":{"type":"expression","settings":{"expressionTemplate":{"source":"NOW()"}}},
 "stamps":{"type":"expression","settings":{"expressionTemplate":{"source":"CONCAT(NOW(), \" / \", MAX(NOW(),NOW()))"}}},
 "day":{"type":"expression","settings":{"expressionTemplate":{"source":"IF(1=1, TODAY(), TODAY())"}}}
 }}`)}})
	r, err := repo.Create(t.Context(), admin, "Note", records.Change{Values: map[string]any{"name": "demo"}})
	if err != nil {
		t.Fatal(err)
	}
	stamp := r.Values["stamp"].(string)
	if r.Values["stamps"] != stamp+" / "+stamp || r.Values["day"] != stamp[:10] {
		t.Fatal(r.Values)
	}
}
