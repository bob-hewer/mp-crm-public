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
		"definition/objects/Permit.json":  {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"vehicle","unique":true}]}},"fields":{"vehicle":{"type":"relation"}},"relations":{"vehicle":{"targets":["Vehicle"]}}}`)},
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
	if err != nil {
		t.Fatal("trashed permit blocked its old key", err)
	}
	old, err := repo.GetTrash(ctx, p, "Permit", two.ID)
	if err != nil || old.Version != two.Version+2 {
		t.Fatal(old, err)
	}
	if _, err = repo.Restore(ctx, p, "Permit", two.ID, old.Version); err != nil {
		t.Fatal(err)
	}
	check("Permit", two.ID, "vehicleId", nil)
	car = check("Vehicle", car.ID, "permitId", one.ID)
	one = check("Permit", one.ID, "vehicleId", car.ID)
	if err = repo.Delete(ctx, p, "Permit", one.ID, one.Version); err != nil {
		t.Fatal(err)
	}
	car = check("Vehicle", car.ID, "permitId", nil)
	car, err = repo.Update(ctx, p, "Vehicle", car.ID, records.Change{Version: car.Version, Values: map[string]any{"name": "new"}})
	if err != nil {
		t.Fatal(err)
	}
	hidden, err := repo.GetTrash(ctx, p, "Permit", one.ID)
	if err != nil || hidden.Values["vehicleId"] != car.ID {
		t.Fatal(hidden, err)
	}
	cleared, err := repo.Update(ctx, p, "Vehicle", car.ID, records.Change{Version: car.Version, Values: map[string]any{"permitId": nil}})
	if err != nil || cleared.Version != car.Version+1 {
		t.Fatal("inverse clear did not advance vehicle version", cleared, err)
	}
	if _, err = repo.Restore(ctx, p, "Permit", one.ID, hidden.Version+1); err != nil {
		t.Fatal(err)
	}
	check("Permit", one.ID, "vehicleId", nil)
	check("Vehicle", car.ID, "permitId", nil)
}

func TestCompositeUniqueGraphAndPreview(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Allocation.json": {Data: []byte(`{"settings":{"indexes":{"groups":[{"id":21,"fields":["payment","code"],"unique":true}]}},"fields":{"payment":{"type":"relation"},"code":{"type":"short_text"}},"relations":{"payment":{"targets":["Payment"]}}}`)},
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
	if err != nil {
		t.Fatal("trashed allocation blocked its old key", err)
	}
	if _, err = repo.Restore(ctx, p, "Allocation", first.ID, first.Version+1); !errors.Is(err, records.ErrRestoreUnique) {
		t.Fatal("restored duplicate group", err)
	}
}

func TestCompositeUniqueConcurrentCreates(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Item.json": {Data: []byte(`{"settings":{"indexes":{"groups":[{"id":51,"fields":["code","name"],"unique":true}]}},"fields":{"code":{"type":"integer"}}}`)},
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
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"settings":{"indexes":{"groups":[{"id":51,"fields":["code","name"],"unique":true}]}},"fields":{"code":{"type":"short_text"},"next":{"type":"relation"}},"relations":{"next":{"targets":["Batch"]}}}`)}})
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
	var duplicate records.Row
	for i := range 3 {
		row, err := repo.Create(ctx, p, "Item", records.Change{Values: map[string]any{"name": "same", "code": 7}})
		if err != nil {
			t.Fatal(err)
		}
		duplicate = row
		if i == 0 {
			if err := repo.Delete(ctx, p, "Item", row.ID, row.Version); err != nil {
				t.Fatal(err)
			}
		}
	}
	db := &Service{sessionPool: pool}
	before := repo.snapshot().Digest()
	checkConflict := func(indexes, path string) *metadata.Catalog {
		t.Helper()
		files["definition/objects/Item.json"].Data = []byte(`{"settings":{"indexes":` + indexes + `},"fields":{"code":{"type":"integer"}}}`)
		c, err := metadata.Load(resources.Factory(), files)
		if err != nil {
			t.Fatal(err)
		}
		err = db.PublishCatalogExpected(ctx, c, false, before)
		issue, ok := metadata.ObjectChangeIssue(err)
		if !ok || issue.Code != "unique_conflict" || issue.Object != "Item" || issue.Path != path {
			t.Fatalf("expected publication conflict at %s, got %+v %v", path, issue, err)
		}
		if got, err := db.CatalogPublication(ctx); err != nil || got != before {
			t.Fatal("publication changed on failure", got, err)
		}
		return c
	}
	checkConflict(`{"fields":[{"field":"code","unique":true}]}`, "/settings/indexes/fields/0")
	c := checkConflict(`{"fields":[{"field":"code"}],"groups":[{"id":71,"fields":["name","code"],"unique":true}]}`, "/settings/indexes/groups/0")
	if err := repo.Delete(ctx, p, "Item", duplicate.ID, duplicate.Version); err != nil {
		t.Fatal(err)
	}
	if err := db.PublishCatalogExpected(ctx, c, false, before); err != nil {
		t.Fatal("only one active row, expected publication", err)
	}
}

func TestRequiredOneToOnePreventsOrphanOnDelete(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Account.json": {Data: []byte(`{"fields":{"card":{"type":"relation","settings":{"required":true}}},"relations":{"card":{"targets":["Card"],"inverseOf":"account"}}}`)},
		"definition/objects/Card.json":    {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"account","unique":true}]}},"fields":{"account":{"type":"relation","settings":{"required":true}}},"relations":{"account":{"targets":["Account"]}}}`)},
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

func TestInvoicePositionUniqueWithinInvoice(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Invoice.json":     {Data: []byte(`{}`)},
		"definition/objects/Order.json":       {Data: []byte(`{}`)},
		"definition/objects/OrderLine.json":   {Data: []byte(`{}`)},
		"definition/objects/InvoiceLine.json": {Data: []byte(`{"settings":{"indexes":{"groups":[{"id":81,"fields":["invoice","order","orderLine"],"unique":true}]}},"fields":{"invoice":{"type":"relation"},"order":{"type":"relation"},"orderLine":{"type":"relation"}},"relations":{"invoice":{"targets":["Invoice"]},"order":{"targets":["Order"]},"orderLine":{"targets":["OrderLine"]}}}`)},
	})
	makeID := func(object string) string { return fCreate(t, repo, p, object, map[string]any{"name": "test"}).ID }
	first, second, order, line := makeID("Invoice"), makeID("Invoice"), makeID("Order"), makeID("OrderLine")
	values := func(invoice, position string) map[string]any {
		return map[string]any{"name": "line", "invoiceId": invoice, "orderId": order, "orderLineId": position}
	}
	one := fCreate(t, repo, p, "InvoiceLine", values(first, line))
	fCreate(t, repo, p, "InvoiceLine", values(second, line))
	fCreate(t, repo, p, "InvoiceLine", values(first, makeID("OrderLine")))
	input := records.Node{Object: "InvoiceLine", ID: records.NewID(), Values: values(first, line)}
	target := records.Ref{Object: input.Object, ID: input.ID}
	selected := map[records.Ref]map[string]any{target: {"orderLineId": line}}
	issues, err := repo.PreviewDraft(ctx, p, input, nil, selected)
	if err != nil || len(issues) != 1 || issues[0].Field != "orderLine" || issues[0].Code != "unique" {
		t.Fatal(issues, err)
	}
	if _, err := repo.Create(ctx, p, input.Object, records.Change{Values: input.Values}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("duplicate line accepted", err)
	}
	if err := repo.Archive(ctx, p, input.Object, one.ID, one.Version); err != nil {
		t.Fatal(err)
	}
	replacement := fCreate(t, repo, p, input.Object, input.Values)
	if _, err := repo.Restore(ctx, p, input.Object, one.ID, one.Version+1); !errors.Is(err, records.ErrRestoreUnique) {
		t.Fatal(err)
	}
	if err := repo.Delete(ctx, p, input.Object, replacement.ID, replacement.Version); err != nil {
		t.Fatal(err)
	}
	_, err = repo.ApplyBatch(ctx, p, input.Object, records.BatchCommand{Action: "restore", Mode: "atomic", Items: []records.VersionedID{{ID: one.ID, Version: 2}, {ID: replacement.ID, Version: 2}}})
	if !errors.Is(err, records.ErrRestoreUnique) {
		t.Fatal(err)
	}
	for _, id := range []string{one.ID, replacement.ID} {
		if row, err := repo.GetTrash(ctx, p, input.Object, id); err != nil || row.Version != 2 {
			t.Fatal("partial restore", row, err)
		}
	}
	if row, err := repo.Restore(ctx, p, input.Object, one.ID, 2); err != nil || row.Version != 3 || row.Values["orderLineId"] != line {
		t.Fatal(row, err)
	}
}

func TestUniqueContactsAndConcurrentRestore(t *testing.T) {
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Person.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"email","dedup":true,"unique":true},{"field":"phone","dedup":true,"unique":true},{"field":"parent","unique":true}]}},"fields":{"email":{"type":"email"},"phone":{"type":"phone"},"parent":{"type":"parent"}},"relations":{"parent":{"targets":["Person"]}}}`)}})
	ctx := t.Context()
	parent := fCreate(t, repo, p, "Person", map[string]any{"name": "parent"})
	data := map[string]any{"name": "first", "email": "a@example.test", "phone": "+12025550129", "parentId": parent.ID, "parentParentType": "Person"}
	row := fCreate(t, repo, p, "Person", data)
	for _, v := range []map[string]any{{"email": " a@EXAMPLE.TEST "}, {"phone": " +12025550129 "}, {"parentId": parent.ID, "parentParentType": "Person"}} {
		candidate := records.Node{Object: "Person", ID: records.NewID(), Values: v}
		chosen := map[records.Ref]map[string]any{{Object: "Person", ID: candidate.ID}: v}
		if issues, err := repo.PreviewDraft(ctx, p, candidate, nil, chosen); err != nil || len(issues) != 1 {
			t.Fatal(issues, err)
		}
		v["name"] = "dup"
		if _, err := repo.Create(ctx, p, "Person", records.Change{Values: v}); !errors.Is(err, records.ErrInvalid) {
			t.Fatal(err)
		}
	}
	other := fCreate(t, repo, p, "Person", map[string]any{"name": "second"})
	checkCandidates := func(want int64) {
		q := records.Query{CandidateField: "parent", Source: &records.QuerySource{Object: "Person", ID: other.ID}, Search: "parent", CountOnly: true}
		page, err := repo.Query(ctx, p, "Person", q)
		if err != nil || page.Total == nil || *page.Total != want {
			t.Fatal(page, err)
		}
	}
	checkCandidates(0)
	if err := repo.Delete(ctx, p, "Person", row.ID, 1); err != nil {
		t.Fatal(err)
	}
	checkCandidates(1)
	b := fCreate(t, repo, p, "Person", data)
	if err := repo.Archive(ctx, p, "Person", b.ID, 1); err != nil {
		t.Fatal(err)
	}
	failures := make(chan error, 2)
	start := make(chan struct{})
	for _, id := range []string{row.ID, b.ID} {
		go func() { <-start; _, err := repo.Restore(ctx, p, "Person", id, 2); failures <- err }()
	}
	close(start)
	x, y := <-failures, <-failures
	if !(x == nil && errors.Is(y, records.ErrRestoreUnique) || y == nil && errors.Is(x, records.ErrRestoreUnique)) {
		t.Fatal(x, y)
	}
	checkCandidates(0)
	if _, err := pool.Exec(ctx, "UPDATE "+objectTable("Person")+" SET in_trash=TRUE WHERE id=$1", other.ID); err != nil {
		t.Fatal(err)
	}
	db := &Service{sessionPool: pool}
	if err := db.PublishCatalogExpected(ctx, repo.snapshot(), false, repo.snapshot().Digest()); err == nil {
		t.Fatal("inconsistent marker accepted")
	}
}
