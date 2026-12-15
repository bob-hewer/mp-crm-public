package postgres

import (
	"encoding/json"
	"fmt"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func TestQueryAggregateInput(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{
 "fields":{"labels":{"type":"string_array"},"price":{"type":"decimal"},"previous":{"type":"relation"},"markers":{"type":"relation_many"}},
 "relations":{"previous":{"targets":["Note"]},"markers":{"targets":["Note"]}}
 }`)}})
	add := func(values map[string]any) string {
		t.Helper()
		row, err := repo.Create(ctx, admin, "Note", records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	parent := add(map[string]any{"name": "parent", "price": "150"})
	first := add(map[string]any{"name": "first", "previousId": parent, "price": "42"})
	second := add(map[string]any{"name": "second", "previousId": parent})
	third := add(map[string]any{"name": "third"})
	fields := map[string]any{"name": "card", "labels": []any{"a", "b"}, "markers": []any{map[string]any{"id": first}, map[string]any{"id": second}, map[string]any{"id": third}}}
	card := add(fields)
	draftID := records.NewID()
	draft := &records.DraftView{ID: draftID, Revision: 1, Values: fields, Related: []records.Node{{Object: "Note", ID: third, Values: map[string]any{"price": "17"}}}}
	saved := &records.QuerySource{Object: "Note", ID: card}
	pending := &records.QuerySource{Object: "Note", ID: draftID, DraftRevision: 1, Draft: draft}
	err := repo.run(ctx, admin, func(tx *recordTx) error {
		if err := tx.allow("Note", "read"); err != nil {
			return err
		}
		check := func(source *records.QuerySource, function, key string, want int) error {
			t.Helper()
			if source != nil {
				key = "$source." + key
			}
			raw := json.RawMessage(fmt.Sprintf(`{"op":"and","args":[{"field":"name","op":"eq","value":"card"},{"expr":"%s(%s)","op":"eq","value":%d}]}`, function, key, want))
			page, err := tx.queryPage("Note", records.Query{Limit: 2, Source: source, Filter: raw, Fields: []string{}, IncludeTotal: true})
			if err != nil {
				t.Errorf("%s: %v", raw, err)
				return err
			}
			if len(page.Items) != 1 || page.Items[0].ID != card || page.Total == nil || *page.Total != 1 {
				t.Errorf("%s source=%+v: %+v", raw, source, page)
			}
			return nil
		}
		for _, source := range []*records.QuerySource{nil, saved, pending} {
			filled, sum := 1, 42
			if source == pending {
				filled, sum = 2, 59
			}
			for _, tc := range []struct {
				call, key string
				want      int
			}{
				{"COUNT", "markers", 3}, {"COUNT", "labels", 2},
				{"COUNT", "markers.price", filled}, {"COUNTBLANK", "markers.price", 3 - filled}, {"SUM", "markers.price", sum},
				{"COUNT", "markers.previous.price", 2}, {"COUNTBLANK", "markers.previous.price", 1},
				{"COUNT_DISTINCT", "markers.previous.price", 1}, {"SUM", "markers.previous.price", 300},
			} {
				if err := check(source, tc.call, tc.key, tc.want); err != nil {
					return err
				}
			}
		}
		tx.actor.SubjectID = records.NewID()
		tx.decisions["Note"] = metadata.RecordAccess{ObjectACL: metadata.ObjectACL{Grants: []metadata.RoleGrant{
			{Action: "read", Scope: "all", Fields: []string{"name", "markers", "previous"}},
			{Action: "read", Scope: "own", Fields: []string{"price"}},
		}}}
		for _, source := range []*records.QuerySource{nil, saved} {
			if err := check(source, "COUNTBLANK", "markers.price", 0); err != nil {
				return err
			}
			if err := check(source, "COUNTBLANK", "markers.previous.price", 1); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
