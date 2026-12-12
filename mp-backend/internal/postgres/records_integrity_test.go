package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

func TestOneToOneOwnerAndInverse(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Vehicle.json": {Data: []byte(`{"fields":{"permit":{"type":"relation"},"permitCopy":{"type":"lookup","settings":{"materialized":true,"calculation":{"path":"permit.name"}}}},"relations":{"permit":{"targets":["Permit"],"inverseOf":"vehicle"}}}`)},
		"definition/objects/Permit.json":  {Data: []byte(`{"fields":{"vehicle":{"type":"relation","settings":{"unique":true}}},"relations":{"vehicle":{"targets":["Vehicle"]}}}`)},
	})
	ctx := t.Context()
	create := func(object, name string) records.Row {
		t.Helper()
		r, err := repo.Create(ctx, p, object, records.Change{Values: map[string]any{"name": name}})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	check := func(object, id, key string, want any) records.Row {
		t.Helper()
		r, err := repo.Get(ctx, p, object, id)
		if got, ok := r.Values[key]; err != nil || !ok || got != want {
			t.Fatalf("expected %s.%s=%v, got %+v %v", object, key, want, r, err)
		}
		return r
	}
	car := create("Vehicle", "Car")
	one, two := create("Permit", "First"), create("Permit", "Second")
	car, err := repo.Update(ctx, p, "Vehicle", car.ID, records.Change{Version: car.Version, Values: map[string]any{"permitId": one.ID}})
	if err != nil || car.Values["permitName"] != "First" {
		t.Fatal(car, err)
	}
	check("Permit", one.ID, "vehicleId", car.ID)
	car, err = repo.ChangeLink(ctx, p, "Vehicle", car.ID, "permit", records.Ref{Object: "Permit", ID: two.ID}, true, car.Version)
	if err != nil || car.Values["permitName"] != "Second" || car.Values["permitCopy"] != "Second" {
		t.Fatal(car, err)
	}
	one = check("Permit", one.ID, "vehicleId", nil)
	two = check("Permit", two.ID, "vehicleId", car.ID)
	_, err = repo.Update(ctx, p, "Permit", one.ID, records.Change{Version: one.Version, Values: map[string]any{"vehicleId": car.ID}})
	if !errors.Is(err, records.ErrInvalid) {
		t.Fatal("occupied inverse accepted", err)
	}
	if err := repo.Delete(ctx, p, "Permit", two.ID, two.Version); err != nil {
		t.Fatal(err)
	}
	check("Vehicle", car.ID, "permitId", nil)
	check("Vehicle", car.ID, "permitCopy", nil)
	_, err = repo.Update(ctx, p, "Permit", one.ID, records.Change{Version: one.Version, Values: map[string]any{"vehicleId": car.ID}})
	if !errors.Is(err, records.ErrInvalid) {
		t.Fatal("trashed permit no longer owns its key", err)
	}
}

func TestCompositeUniqueGraphAndPreview(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Allocation.json": {Data: []byte(`{"settings":{"uniqueSets":[["payment","code"]]},"fields":{"payment":{"type":"relation"},"code":{"type":"short_text"}},"relations":{"payment":{"targets":["Payment"]}}}`)},
		"definition/objects/Payment.json":    {Data: []byte(`{"fields":{"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Allocation"],"inverseOf":"payment"}}}`)},
	})
	ctx := t.Context()
	create := func(obj string, values map[string]any) records.Row {
		t.Helper()
		r, err := repo.Create(ctx, p, obj, records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	a := create("Payment", map[string]any{"name": "A"})
	b := create("Payment", map[string]any{"name": "B"})
	first := create("Allocation", map[string]any{"name": "One", "code": "X", "paymentId": a.ID})
	second := create("Allocation", map[string]any{"name": "Two", "code": "X", "paymentId": b.ID})
	detached := create("Allocation", map[string]any{"name": "Three", "code": "X"})
	create("Allocation", map[string]any{"name": "Four", "code": "X"})
	assertIssue := func(issues []records.FieldError, id, field string) {
		t.Helper()
		if len(issues) != 1 || issues[0].ID != id || issues[0].Field != field || issues[0].Code != "unique" {
			t.Fatalf("expected unique on %s.%s, got %+v", id, field, issues)
		}
	}
	values := map[string]any{"paymentId": a.ID}
	ref := records.Ref{Object: "Allocation", ID: second.ID}
	issues, err := repo.PreviewDraft(ctx, p, records.Node{Object: ref.Object, ID: ref.ID, Version: second.Version, Values: values}, nil, map[records.Ref]map[string]any{ref: values})
	if err != nil {
		t.Fatal(err)
	}
	assertIssue(issues, ref.ID, "payment")
	_, err = repo.Update(ctx, p, "Allocation", second.ID, records.Change{Version: second.Version, Values: values})
	assertIssue(records.ValidationIssues(err), ref.ID, "payment")
	a, err = repo.Get(ctx, p, "Payment", a.ID)
	if err != nil {
		t.Fatal(err)
	}
	inverseValues := map[string]any{"items": []any{map[string]any{"id": first.ID}, map[string]any{"id": detached.ID}}}
	payment := records.Ref{Object: "Payment", ID: a.ID}
	issues, err = repo.PreviewDraft(ctx, p, records.Node{Object: "Payment", ID: a.ID, Version: a.Version, Values: inverseValues}, nil, map[records.Ref]map[string]any{payment: inverseValues})
	if err != nil {
		t.Fatal(err)
	}
	assertIssue(issues, a.ID, "items")
	_, err = repo.ChangeLink(ctx, p, "Payment", a.ID, "items", records.Ref{Object: "Allocation", ID: detached.ID}, true, a.Version)
	assertIssue(records.ValidationIssues(err), a.ID, "items")
	if err := repo.Delete(ctx, p, "Allocation", first.ID, first.Version); err != nil {
		t.Fatal(err)
	}
	_, err = repo.Update(ctx, p, "Allocation", second.ID, records.Change{Version: second.Version, Values: values})
	assertIssue(records.ValidationIssues(err), ref.ID, "payment")
}

func TestCompositeUniqueConcurrentCreates(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Item.json": {Data: []byte(`{"settings":{"uniqueSets":[["code","name"]]},"fields":{"code":{"type":"integer"}}}`)},
	})
	ctx := t.Context()
	results := make(chan error, 2)
	for range 2 {
		go func() {
			_, err := repo.Create(ctx, p, "Item", records.Change{Values: map[string]any{"name": "A", "code": 7}})
			results <- err
		}()
	}
	a, b := <-results, <-results
	if a == nil {
		a, b = b, a
	}
	if b != nil || !errors.Is(a, records.ErrInvalid) {
		t.Fatal(a, b)
	}
	issues := records.ValidationIssues(a)
	if len(issues) != 1 || issues[0].Code != "unique" {
		t.Fatal(issues)
	}
}

func TestCompositeUniqueGraphSwaps(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"settings":{"uniqueSets":[["code","name"]]},"fields":{"code":{"type":"short_text"},"next":{"type":"relation"}},"relations":{"next":{"targets":["Batch"]}}}`)}})
	ctx := t.Context()
	child := records.NewID()
	row, err := repo.Create(ctx, p, "Batch", records.Change{Values: map[string]any{"code": "A", "name": "same", "nextId": child}, Related: []records.Node{{Object: "Batch", ID: child, Values: map[string]any{"code": "B", "name": "same"}}}})
	if err != nil {
		t.Fatal(err)
	}
	first := records.Ref{Object: "Batch", ID: row.ID}
	change := map[string]any{"code": "B"}
	related := []records.Node{{Object: "Batch", ID: child, Version: 1, Values: map[string]any{"code": "A"}}}
	issues, err := repo.PreviewDraft(ctx, p, records.Node{Object: "Batch", ID: row.ID, Version: 1, Values: change}, related, map[records.Ref]map[string]any{first: change})
	if err != nil || len(issues) > 0 {
		t.Fatal(err, issues)
	}
	row, err = repo.Update(ctx, p, "Batch", row.ID, records.Change{Version: 1, Values: change, Related: related})
	if err != nil || row.Values["code"] != "B" {
		t.Fatal(err, row)
	}
	related[0].Version = 2
	related[0].Values = map[string]any{"code": "D"}
	_, err = repo.Update(ctx, p, "Batch", row.ID, records.Change{Version: 2, Values: map[string]any{"code": "D"}, Related: related})
	if !errors.Is(err, records.ErrInvalid) {
		t.Fatal("graph collision accepted", err)
	}
	got, err := repo.Get(ctx, p, "Batch", child)
	if err != nil || got.Values["code"] != "A" || got.Version != 2 {
		t.Fatal("graph release escaped transaction", err, got)
	}
}

func TestCompositeUniquePublicationChecksTrash(t *testing.T) {
	files := fstest.MapFS{"definition/objects/Item.json": {Data: []byte(`{"fields":{"code":{"type":"integer"}}}`)}}
	repo, pool, p := recordFixture(t, files)
	ctx := t.Context()
	for i := range 2 {
		row, err := repo.Create(ctx, p, "Item", records.Change{Values: map[string]any{"name": "same", "code": 7}})
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			if err := repo.Delete(ctx, p, "Item", row.ID, row.Version); err != nil {
				t.Fatal(err)
			}
		}
	}
	files["definition/objects/Item.json"].Data = []byte(`{"settings":{"uniqueSets":[["name","code"]]},"fields":{"code":{"type":"integer"}}}`)
	c, err := metadata.Load(resources.Factory(), files)
	if err != nil {
		t.Fatal(err)
	}
	db := &Service{sessionPool: pool}
	before := repo.snapshot().Digest()
	err = db.PublishCatalogExpected(ctx, c, false, before)
	issue, ok := metadata.ObjectChangeIssue(err)
	if !ok || issue.Code != "unique_conflict" || issue.Object != "Item" || issue.Path != "/settings/uniqueSets/0" {
		t.Fatalf("expected addressed publication conflict, got %+v %v", issue, err)
	}
	if got, err := db.CatalogPublication(ctx); err != nil || got != before {
		t.Fatal("publication changed on failure", got, err)
	}
}

func TestRequiredOneToOnePreventsOrphanOnDelete(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Account.json": {Data: []byte(`{"fields":{"card":{"type":"relation","settings":{"required":true}}},"relations":{"card":{"targets":["Card"],"inverseOf":"account"}}}`)},
		"definition/objects/Card.json":    {Data: []byte(`{"fields":{"account":{"type":"relation","settings":{"unique":true,"required":true}}},"relations":{"account":{"targets":["Account"]}}}`)},
	})
	ctx := t.Context()
	id := records.NewID()
	account, err := repo.Create(ctx, p, "Account", records.Change{Values: map[string]any{"name": "Account", "cardId": id}, Related: []records.Node{{Object: "Card", ID: id, Values: map[string]any{"name": "Card"}}}})
	if err != nil {
		t.Fatal(err)
	}
	for object, id := range map[string]string{"Card": id, "Account": account.ID} {
		if err := repo.Delete(ctx, p, object, id, 1); !errors.Is(err, records.ErrInvalid) || len(records.ValidationIssues(err)) > 0 {
			t.Fatal(object, err)
		}
	}
	got, err := repo.Get(ctx, p, "Account", account.ID)
	if err != nil || got.Values["cardId"] != id || got.Version != 1 {
		t.Fatal(err, got)
	}
}
