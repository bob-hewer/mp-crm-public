package postgres

import (
	"encoding/json"
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func TestQueryCollectionBothDirections(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{
 "fields":{"labels":{"type":"string_array"},"rank":{"type":"integer"},"price":{"type":"decimal"},"previous":{"type":"relation"},
 "children":{"type":"relation_many"},"tags":{"type":"relation_many"}},
 "relations":{"previous":{"targets":["Note"]},"children":{"targets":["Note"],"inverseOf":"previous"},"tags":{"targets":["Note"]}}
 }`)}})
	ctx := t.Context()
	add := func(values map[string]any) string {
		t.Helper()
		row, err := repo.Create(ctx, admin, "Note", records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	first := add(map[string]any{"name": "first", "labels": []any{"first", "second", "name'x"}, "rank": 10, "price": "42.00"})
	second := add(map[string]any{"name": "second", "rank": 42, "previousId": first, "tags": []any{map[string]any{"id": first}}})
	for _, tc := range []struct{ text, id string }{
		{`rank oneOf [0,42]`, second},
		{`price oneOf ["42.0"]`, first},
		{`price notOneOf ["42"]`, second},
		{`name oneOf ["first","third"]`, first},
		{`rank notOneOf [10]`, second},
		{`name oneOf labels`, first},
		{`name notOneOf labels`, second},
		{`labels contains name`, first},
		{`labels notContains name`, second},
		{`labels contains "name'x"`, first},
		{`labels notContains "second"`, second},
		{`name oneOf previous.labels`, second},
		{`previous.labels contains name`, second},
		{`children contains "` + second + `"`, first},
		{`tags contains "` + first + `"`, second},
		{`tags notContains "` + first + `"`, first},
		{`previous.children contains "` + second + `"`, second},
		{`name contains "irs"`, first},
	} {
		page, err := repo.Query(ctx, admin, "Note", records.Query{FilterText: tc.text, Fields: []string{}, IncludeTotal: true})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != tc.id || page.Total == nil || *page.Total != 1 {
			t.Errorf("%s: %+v %v", tc.text, page, err)
		}
	}
	draftID := records.NewID()
	draft := &records.DraftView{ID: draftID, Revision: 1, Values: map[string]any{"labels": []any{"second"}}}
	for _, tc := range []struct {
		text, id string
		source   records.QuerySource
	}{
		{`name oneOf $source.labels`, second, records.QuerySource{Object: "Note", ID: draftID, DraftRevision: 1, Draft: draft}},
		{`labels contains $source.name`, first, records.QuerySource{Object: "Note", ID: second}},
	} {
		page, err := repo.Query(ctx, admin, "Note", records.Query{FilterText: tc.text, Source: &tc.source})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != tc.id {
			t.Errorf("%s: %+v %v", tc.text, page, err)
		}
	}
	for _, raw := range []string{
		`{"field":"rank","op":"oneOf","value":[42,43]}`,
		`{"field":"labels","op":"notContains","value":{"field":"name"}}`,
		`{"field":"name","op":"oneOf","value":{"field":"previous.labels"}}`,
	} {
		page, err := repo.Query(ctx, admin, "Note", records.Query{Filter: json.RawMessage(raw)})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != second {
			t.Errorf("%s: %+v %v", raw, page, err)
		}
	}
	for _, text := range []string{`rank oneOf []`, `rank oneOf [1]`, `labels contains "irs"`} {
		page, err := repo.Query(ctx, admin, "Note", records.Query{FilterText: text})
		if err != nil || len(page.Items) != 0 {
			t.Errorf("%s: %+v %v", text, page, err)
		}
	}
	for _, text := range []string{`rank oneOf ["42"]`, `rank oneOf labels`, `labels contains 42`, `labels contains labels`, `tags contains "broken"`, `rank notContains 42`, `labels oneOf labels`} {
		if _, err := repo.Query(ctx, admin, "Note", records.Query{FilterText: text}); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("%s: %v", text, err)
		}
	}
	err := repo.run(ctx, admin, func(tx *recordTx) error {
		if err := tx.allow("Note", "read"); err != nil {
			return err
		}
		tx.actor.SubjectID = records.NewID()
		tx.decisions["Note"] = metadata.RecordAccess{ObjectACL: metadata.ObjectACL{Grants: []metadata.RoleGrant{
			{Action: "read", Scope: "all", Fields: []string{"name"}},
			{Action: "read", Scope: "own", Fields: []string{"labels", "tags"}},
		}}}
		for _, text := range []string{`labels contains name`, `not labels contains name`, `labels notContains "x"`, `name notOneOf labels`, `tags notContains "` + first + `"`} {
			page, err := tx.queryPage("Note", records.Query{FilterText: text, CountOnly: true})
			if err != nil {
				return err
			}
			if page.Total == nil || *page.Total != 0 {
				t.Errorf("%s exposed hidden values: %+v", text, page)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
