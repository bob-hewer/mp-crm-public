package postgres

import (
	"reflect"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/records"
)

func TestPreviewUniqueUsesFinalGraphAndDatabaseKeysWithoutWriting(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Document.json": {Data: []byte(`{"fields":{"code":{"type":"short_text","settings":{"unique":true}},"cost":{"type":"currency","settings":{"unique":true}},"labels":{"type":"string_array","settings":{"unique":true}},"owner":{"type":"relation","settings":{"unique":true}}},"relations":{"owner":{"targets":["Document"]}}}`)}})
	makeRow := func(values map[string]any) records.Row {
		t.Helper()
		r, e := repo.Create(ctx, p, "Document", records.Change{Values: values})
		if e != nil {
			t.Fatal(e)
		}
		return r
	}
	a := makeRow(map[string]any{"name": "a", "code": "A", "costValue": "1.0", "costCurrency": "USD", "labels": []any{"red", "blue"}})
	b := makeRow(map[string]any{"name": "b", "code": "B", "ownerId": a.ID})
	hidden := makeRow(map[string]any{"name": "deleted", "code": "retained"})
	if err := repo.Delete(ctx, p, "Document", hidden.ID, hidden.Version); err != nil {
		t.Fatal(err)
	}
	type proposal struct {
		row    records.Row
		values map[string]any
	}
	for _, tc := range []struct {
		name        string
		node        proposal
		peers       []proposal
		field, code string
	}{
		{"stored conflict", proposal{records.Row{}, map[string]any{"code": "A"}}, nil, "code", "unique"},
		{"own value", proposal{a, map[string]any{"code": "A"}}, nil, "code", ""},
		{"draft collides with existing ID is not a release", proposal{records.Row{ID: a.ID}, map[string]any{"code": "A"}}, nil, "code", "unique"},
		{"nulls are distinct", proposal{records.Row{}, map[string]any{"code": nil}}, []proposal{{records.Row{}, map[string]any{"code": nil}}}, "code", ""},
		{"two drafts", proposal{records.Row{}, map[string]any{"code": "free"}}, []proposal{{records.Row{}, map[string]any{"code": "free"}}}, "code", "unique"},
		{"explicit swap", proposal{a, map[string]any{"code": "B"}}, []proposal{{b, map[string]any{"code": "A"}}}, "code", ""},
		{"peer clears the key", proposal{a, map[string]any{"code": "B"}}, []proposal{{b, map[string]any{"code": nil}}}, "code", ""},
		{"peer retains the key", proposal{a, map[string]any{"code": "B"}}, []proposal{{b, map[string]any{"code": "B"}}}, "code", "unique"},
		{"untouched peer owns the key", proposal{a, map[string]any{"code": "B"}}, []proposal{{b, map[string]any{"name": "renamed"}}}, "code", "unique"},
		{"retained deleted row still owns value", proposal{records.Row{}, map[string]any{"code": "retained"}}, nil, "code", "unique"},
		{"compound decimal database equality", proposal{records.Row{}, map[string]any{"costValue": "1.00", "costCurrency": "USD"}}, nil, "cost", "unique"},
		{"compound other currency", proposal{records.Row{}, map[string]any{"costValue": "1.00", "costCurrency": "RUB"}}, nil, "cost", ""},
		{"jsonb collection", proposal{records.Row{}, map[string]any{"labels": []any{"red", "blue"}}}, nil, "labels", "unique"},
		{"unique foreign key", proposal{records.Row{}, map[string]any{"ownerId": a.ID}}, nil, "owner", "relation_occupied"},
		{"release unique foreign key", proposal{records.Row{}, map[string]any{"ownerId": a.ID}}, []proposal{{b, map[string]any{"ownerId": nil}}}, "owner", ""},
		{"only target field reported", proposal{a, map[string]any{"code": "B", "name": "free"}}, nil, "name", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := repo.snapshot()
			g, err := records.NewGraph(c, "Document", tc.node.row)
			if err != nil {
				t.Fatal(err)
			}
			input := map[records.Ref]records.Input{}
			add := func(node *records.Record, values map[string]any) {
				t.Helper()
				if err := node.Assign(values); err != nil {
					t.Fatal(err)
				}
				in, err := records.DecodeValuesFor(c, p, node.Ref(), values, false)
				if err != nil {
					t.Fatal(err)
				}
				input[node.Ref()] = in
			}
			add(g.Root(), tc.node.values)
			for _, peer := range tc.peers {
				other, err := g.Track("Document", peer.row)
				if err != nil {
					t.Fatal(err)
				}
				add(other, peer.values)
			}
			target := g.Root().Ref()
			var issues []records.FieldError
			err = pgx.BeginTxFunc(ctx, pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
				session := recordTx{Tx: tx, ctx: ctx, actor: p, recordModel: repo.modelFor(c)}
				var e error
				issues, e = session.previewUnique(g, input, target, map[string]bool{tc.field: true})
				return e
			})
			if err != nil {
				t.Fatal(err)
			}
			if tc.code == "" {
				if len(issues) != 0 {
					t.Fatal("unexpected conflict", issues)
				}
				return
			}
			want := records.FieldError{Object: target.Object, ID: target.ID, Field: tc.field, Code: tc.code}
			if len(issues) != 1 || !reflect.DeepEqual(issues[0], want) {
				t.Fatalf("expected only submitted address %v, got %v", want, issues)
			}
		})
	}
}
