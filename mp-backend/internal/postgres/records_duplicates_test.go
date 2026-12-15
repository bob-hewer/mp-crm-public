package postgres

import (
	"slices"
	"testing"
	"testing/fstest"
)

func TestDuplicateHintsAreSeparateFromUniqueKeys(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Customer.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"email","dedup":true,"unique":true},{"field":"phone","dedup":true}],"groups":[{"id":9007199254740991,"fields":["name","region"],"unique":true}]}},"fields":{"region":{"type":"integer"},"phone":{"type":"phone"},"email":{"type":"email"}}}`)}})
	ctx := t.Context()
	view, err := repo.RecordSchema(ctx, p, "Customer")
	if err != nil || view.Indexes == nil || len(view.Indexes.Fields) != 2 || len(view.Indexes.Groups) != 1 {
		t.Fatal(view, err)
	}
	group := view.Indexes.Groups[0]
	if group.ID != 9007199254740991 || !group.Unique || !slices.Equal(group.Fields, []string{"name", "region"}) {
		t.Fatal(group)
	}
	a := fCreate(t, repo, p, "Customer", map[string]any{"phone": "+12025550129", "email": "a@example.test", "name": "One", "region": 1})
	b := fCreate(t, repo, p, "Customer", map[string]any{"phone": "+12025550129", "name": "Two"})
	hints, err := repo.Duplicates(ctx, p, "Customer", map[string]any{"email": " a@EXAMPLE.TEST ", "phone": " +12025550129 ", "name": "One", "region": 1}, "")
	if err != nil || len(hints) != 4 {
		t.Fatal(hints, err)
	}
	groupHits := 0
	for _, h := range hints {
		if h.Version != 1 || len(h.Fields) == 0 || h.Unique != (h.Fields[0] != "phone") || h.Unique && h.ID != a.ID {
			t.Fatal(h)
		}
		if slices.Equal(h.Fields, group.Fields) {
			groupHits++
			if h.GroupID != group.ID {
				t.Fatal(h)
			}
		} else if h.GroupID != 0 || len(h.Fields) != 1 {
			t.Fatal(h)
		}
	}
	if groupHits != 1 {
		t.Fatal(hints)
	}
	hits, err := repo.Duplicates(ctx, p, "Customer", map[string]any{"phone": "+12025550129", "name": "One"}, a.ID)
	if err != nil || len(hits) != 1 || hits[0].ID != b.ID || hits[0].Unique {
		t.Fatal(hits, err)
	}
	if err := repo.Delete(ctx, p, "Customer", b.ID, b.Version); err != nil {
		t.Fatal(err)
	}
	hits, err = repo.Duplicates(ctx, p, "Customer", map[string]any{"phone": "+12025550129"}, a.ID)
	if err != nil || len(hits) != 0 {
		t.Fatal(hits, err)
	}
	if hits, err = repo.Duplicates(ctx, p, "Customer", map[string]any{"region": 1}, ""); err != nil || len(hits) != 0 {
		t.Fatal(hits, err)
	}
}

func TestExactAndAdvisoryMatchesOnOneTextField(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Customer.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"name","dedup":true,"unique":true}]}}}`)}})
	first := fCreate(t, repo, p, "Customer", map[string]any{"name": "Анна"})
	second := fCreate(t, repo, p, "Customer", map[string]any{"name": "АННА"})
	hits, err := repo.Duplicates(ctx, p, "Customer", map[string]any{"name": "Анна"}, "")
	if err != nil || len(hits) != 2 || hits[0].ID != first.ID || !hits[0].Unique || hits[1].ID != second.ID || hits[1].Unique {
		t.Fatal(hits, err)
	}
}

func TestIndependentDuplicateFields(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Customer.json": {Data: []byte(`{"settings":{"titleField":"display","indexes":{"fields":[{"field":"display","dedup":true},{"field":"region","dedup":true},{"field":"parent","dedup":true},{"field":"code","dedup":true},{"field":"email","unique":true},{"field":"phone"}]}},"fields":{"code":{"type":"short_text","settings":{"query":{"filter":false}}},"display":{"type":"short_text","settings":{"editability":"read_only_after_create"}},"parent":{"type":"relation"},"region":{"type":"integer"},"phone":{"type":"phone"},"email":{"type":"email"}},"relations":{"parent":{"targets":["Customer"]}}}`)}})
	type vals = map[string]any
	const obj = "Customer"
	view, err := repo.RecordSchema(ctx, p, obj)
	if err != nil || view.Indexes == nil || view.Indexes.Groups == nil || len(view.Indexes.Groups) != 0 {
		t.Fatal(view, err)
	}
	var hints []string
	for _, index := range view.Indexes.Fields {
		if index.Dedup {
			hints = append(hints, index.Field)
		}
	}
	if !slices.Equal(hints, []string{"display", "region", "parent"}) {
		t.Fatal(view, err)
	}
	parent := fCreate(t, repo, p, obj, vals{"name": "HQ"})
	first := fCreate(t, repo, p, obj, vals{"name": "A", "code": "private", "display": "Анна Иванова", "phone": "+12025550129", "email": "a@example.test", "region": 1})
	second := fCreate(t, repo, p, obj, vals{"name": "B", "display": "Иван Петров", "region": 2, "parentId": parent.ID})
	hits, err := repo.Duplicates(ctx, p, obj, vals{"display": "  АННА иванова ", "email": "new@example.test", "region": 2, "phone": "+12025550129", "parentId": parent.ID}, "")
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
	hits, err = repo.Duplicates(ctx, p, obj, vals{"phone": "+12025550129", "display": "   ", "code": "private"}, "")
	if err != nil || len(hits) > 0 {
		t.Fatal(hits, err)
	}
}

func TestRootRecordDuplicateLimit(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Customer.json": {Data: []byte(`{
	"settings":{"indexes":{"fields":[{"field":"ref","unique":true},{"field":"name","dedup":true},{"field":"city","dedup":true},{"field":"area","dedup":true},{"field":"branch","dedup":true},{"field":"site","dedup":true}]}},
	"fields":{"ref":{"type":"integer"},"city":{"type":"short_text"},"area":{"type":"short_text"},"branch":{"type":"short_text"},"site":{"type":"short_text"}}
	}`)}})
	ctx := t.Context()
	values := map[string]any{"ref": 1}
	exact := fCreate(t, repo, p, "Customer", map[string]any{"ref": 1, "name": "Customer"})
	fields := []string{"name", "city", "area", "branch", "site"}
	for _, field := range fields {
		values[field] = "test"
		for range 41 {
			fCreate(t, repo, p, "Customer", map[string]any{"name": "other", field: "test"})
		}
	}
	hits, err := repo.Duplicates(ctx, p, "Customer", values, "")
	if err != nil {
		t.Fatal(err)
	}
	roots := map[string]bool{}
	counts := map[string]int{}
	for _, hit := range hits {
		roots[hit.ID] = true
		counts[hit.Fields[0]]++
	}
	if len(roots) != 200 || !roots[exact.ID] {
		t.Fatalf("roots=%d exact=%v", len(roots), roots[exact.ID])
	}
	for _, field := range fields {
		if counts[field] < 39 || counts[field] > 40 {
			t.Fatalf("field lost its share of suggestions: %v", counts)
		}
	}
}
