package postgres

import (
	"slices"
	"testing"
	"testing/fstest"
)

func TestDuplicateHintsAreSeparateFromUniqueKeys(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Customer.json": {Data: []byte(`{"settings":{"uniqueSets":[["name","region"]]},"fields":{"region":{"type":"integer"},"phone":{"type":"phone"},"email":{"type":"email","settings":{"unique":true}}}}`)}})
	ctx := t.Context()
	a := fCreate(t, repo, p, "Customer", map[string]any{"phone": "+12345", "email": "a@example.test", "name": "One", "region": 1})
	b := fCreate(t, repo, p, "Customer", map[string]any{"phone": "+12345", "name": "Two"})
	hints, err := repo.Duplicates(ctx, p, "Customer", map[string]any{"email": " a@EXAMPLE.TEST ", "phone": " +12345 ", "name": "One", "region": 1}, "")
	if err != nil || len(hints) != 4 {
		t.Fatal(hints, err)
	}
	for _, h := range hints {
		if h.Version != 1 || h.Unique != (h.Fields[0] != "phone") || h.Unique && h.ID != a.ID {
			t.Fatal(h)
		}
	}
	hits, err := repo.Duplicates(ctx, p, "Customer", map[string]any{"phone": "+12345", "name": "One"}, a.ID)
	if err != nil || len(hits) != 1 || hits[0].ID != b.ID || hits[0].Unique {
		t.Fatal(hits, err)
	}
	if err := repo.Delete(ctx, p, "Customer", b.ID, b.Version); err != nil {
		t.Fatal(err)
	}
	hits, err = repo.Duplicates(ctx, p, "Customer", map[string]any{"phone": "+12345"}, a.ID)
	if err != nil || len(hits) != 0 {
		t.Fatal(hits, err)
	}
	if hits, err = repo.Duplicates(ctx, p, "Customer", map[string]any{"region": 1}, ""); err != nil || len(hits) != 0 {
		t.Fatal(hits, err)
	}
}

func TestExactAndAdvisoryMatchesOnOneTextField(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Customer.json": {Data: []byte(`{"settings":{"indexes":[{"field":"name","dedup":true,"unique":true}]}}`)}})
	first := fCreate(t, repo, p, "Customer", map[string]any{"name": "Анна"})
	second := fCreate(t, repo, p, "Customer", map[string]any{"name": "АННА"})
	hits, err := repo.Duplicates(ctx, p, "Customer", map[string]any{"name": "Анна"}, "")
	if err != nil || len(hits) != 2 || hits[0].ID != first.ID || !hits[0].Unique || hits[1].ID != second.ID || hits[1].Unique {
		t.Fatal(hits, err)
	}
}

func TestIndependentDuplicateFields(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Customer.json": {Data: []byte(`{"settings":{"titleField":"display","indexes":[{"field":"display","dedup":true},{"field":"region","dedup":true},{"field":"parent","dedup":true},{"field":"code","dedup":true},{"field":"email","unique":true},{"field":"phone"}]},"fields":{"code":{"type":"short_text","settings":{"query":{"filter":false}}},"display":{"type":"short_text","settings":{"editability":"read_only_after_create"}},"parent":{"type":"relation"},"region":{"type":"integer"},"phone":{"type":"phone"},"email":{"type":"email"}},"relations":{"parent":{"targets":["Customer"]}}}`)}})
	type vals = map[string]any
	const obj = "Customer"
	view, err := repo.RecordSchema(ctx, p, obj)
	var hints []string
	for _, index := range view.Indexes {
		if index.Dedup {
			hints = append(hints, index.Field)
		}
	}
	if err != nil || !slices.Equal(hints, []string{"display", "region", "parent"}) {
		t.Fatal(view, err)
	}
	parent := fCreate(t, repo, p, obj, vals{"name": "HQ"})
	first := fCreate(t, repo, p, obj, vals{"name": "A", "code": "private", "display": "Анна Иванова", "phone": "+12345", "email": "a@example.test", "region": 1})
	second := fCreate(t, repo, p, obj, vals{"name": "B", "display": "Иван Петров", "region": 2, "parentId": parent.ID})
	hits, err := repo.Duplicates(ctx, p, obj, vals{"display": "  АННА иванова ", "email": "new@example.test", "region": 2, "phone": "+12345", "parentId": parent.ID}, "")
	if err != nil || len(hits) != 3 || hits[0].ID != first.ID || hits[1].ID != second.ID || hits[2].ID != second.ID {
		t.Fatal(hits, err)
	}
	for i, h := range hits {
		if h.Unique || !slices.Equal(h.Fields, []string{hints[i]}) {
			t.Fatal(h)
		}
	}
	hits, err = repo.Duplicates(ctx, p, obj, vals{"display": "Анна Иванова", "email": "a@EXAMPLE.TEST"}, second.ID)
	if err != nil || len(hits) != 2 || !hits[0].Unique || hits[1].Unique || hits[0].ID != first.ID || hits[1].ID != first.ID {
		t.Fatal(hits, err)
	}
	hits, err = repo.Duplicates(ctx, p, obj, vals{"phone": "+12345", "display": "   ", "code": "private"}, "")
	if err != nil || len(hits) > 0 {
		t.Fatal(hits, err)
	}
}
