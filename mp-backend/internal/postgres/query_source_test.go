package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

func TestQuerySourceGraph(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"rank":{"type":"integer"},"parent":{"type":"relation"}},"relations":{"parent":{"targets":["Note"]}}}`)}})
	makeRow := func(rank int64) records.Row {
		t.Helper()
		row, err := repo.Create(ctx, admin, "Note", records.Change{Values: map[string]any{"name": "Row", "rank": rank}})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	low, high := makeRow(2), makeRow(5)
	q := records.Query{FilterText: "rank > $source.rank", Source: &records.QuerySource{Object: "Note", ID: low.ID}}
	check := func(want int) {
		t.Helper()
		page, err := repo.Query(ctx, admin, "Note", q)
		if err != nil || len(page.Items) != want || want == 1 && page.Items[0].ID != high.ID {
			t.Fatalf("%+v %v", page, err)
		}
	}
	check(1)
	id, child := records.NewID(), records.NewID()
	draft := &records.DraftView{ID: id, Revision: 2, Values: map[string]any{"parentId": child}, Related: []records.Node{{Object: "Note", ID: child, Values: map[string]any{"parentId": low.ID, "rank": 7}}}}
	q.Source = &records.QuerySource{Object: "Note", ID: id, DraftRevision: 2, Draft: draft}
	q.FilterText = "rank < $source.parent.rank"
	check(2)
	q.FilterText = "(rank > $source.parent.parent.rank and (rank = 5 or rank = 9)) or rank < 0"
	check(1)
	if _, err := repo.Update(ctx, admin, "Note", low.ID, records.Change{Version: low.Version, Values: map[string]any{"rank": 6}}); err != nil {
		t.Fatal(err)
	}
	check(0)
	if _, err := repo.Get(ctx, admin, "Note", id); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	q.Source.DraftRevision++
	if _, err := repo.Query(ctx, admin, "Note", q); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
}
