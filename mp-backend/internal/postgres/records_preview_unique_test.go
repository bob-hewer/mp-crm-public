package postgres

import (
	"reflect"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

func TestPreviewUniqueUsesFinalGraphAndDatabaseKeysWithoutWriting(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Document.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"code","unique":true},{"field":"cost","unique":true},{"field":"owner","unique":true}]}},"fields":{"code":{"type":"short_text"},"cost":{"type":"currency"},"owner":{"type":"relation"}},"relations":{"owner":{"targets":["Document"]}}}`)}})
	makeRow := func(values map[string]any) records.Row {
		t.Helper()
		r, e := repo.Create(ctx, p, "Document", records.Change{Values: values})
		if e != nil {
			t.Fatal(e)
		}
		return r
	}
	a := makeRow(map[string]any{"name": "a", "code": "A", "costValue": "1.0", "costCurrency": "USD"})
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
		{"deleted row releases value", proposal{records.Row{}, map[string]any{"code": "retained"}}, nil, "code", ""},
		{"compound decimal database equality", proposal{records.Row{}, map[string]any{"costValue": "1.00", "costCurrency": "USD"}}, nil, "cost", "unique"},
		{"compound other currency", proposal{records.Row{}, map[string]any{"costValue": "1.00", "costCurrency": "RUB"}}, nil, "cost", ""},

		{"unique foreign key", proposal{records.Row{}, map[string]any{"ownerId": a.ID}}, nil, "owner", "relation_occupied"},
		{"release unique foreign key", proposal{records.Row{}, map[string]any{"ownerId": a.ID}}, []proposal{{b, map[string]any{"ownerId": nil}}}, "owner", ""},
		{"only target field reported", proposal{a, map[string]any{"code": "B", "name": "free"}}, nil, "name", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			asNode := func(item proposal) records.Node {
				id := item.row.ID
				if id == "" {
					id = records.NewID()
				}
				return records.Node{Object: "Document", ID: id, Version: item.row.Version, Values: item.values}
			}
			root := asNode(tc.node)
			var related []records.Node
			for _, peer := range tc.peers {
				related = append(related, asNode(peer))
			}
			target := records.Ref{Object: root.Object, ID: root.ID}
			selected := map[string]any{tc.field: true}
			if tc.field == "cost" || tc.field == "owner" {
				selected = tc.node.values // Compound and relation fields use attribute keys on the wire.
			}
			issues, err := repo.PreviewDraft(ctx, p, root, related, map[records.Ref]map[string]any{target: selected})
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

func TestDraftReportsOverlappingKeysWithoutRepeatingFields(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Line.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"email","dedup":true,"unique":true}],"groups":[{"id":"ab","fields":["a","b"],"unique":true},{"id":"cd","fields":["c","d"],"unique":true},{"id":"ad","fields":["a","d"],"unique":true}]}},"fields":{"a":{"type":"integer"},"b":{"type":"integer"},"c":{"type":"integer"},"d":{"type":"integer"},"email":{"type":"email"}}}`)}})
	vals := map[string]any{"name": "old", "a": 1, "b": 2, "c": 3, "d": 4, "email": "user@example.com"}
	fCreate(t, repo, p, "Line", vals)
	vals["email"] = "user@EXAMPLE.COM"
	node := records.Node{Object: "Line", ID: records.NewID(), Values: vals}
	selected := map[records.Ref]map[string]any{{Object: node.Object, ID: node.ID}: vals}
	issues, err := repo.PreviewDraft(t.Context(), p, node, nil, selected)
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]bool{}
	for _, issue := range issues {
		if issue.ID != node.ID || issue.Code != "unique" || found[issue.Field] {
			t.Fatal(issues)
		}
		found[issue.Field] = true
	}
	if !reflect.DeepEqual(found, map[string]bool{"a": true, "c": true, "email": true}) {
		t.Fatalf("missing key diagnostics: %+v", issues)
	}
}
