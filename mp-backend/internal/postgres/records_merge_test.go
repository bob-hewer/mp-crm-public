package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

func TestMergeMovesRequiredLinksAndReclaimsKeyAtomically(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Customer.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"email","dedup":true,"unique":true}]}},"fields":{"email":{"type":"email"},"orders":{"type":"relation_many"}},"relations":{"orders":{"targets":["Order"],"inverseOf":"buyer"}}}`)},
		"definition/objects/Order.json":    {Data: []byte(`{"fields":{"buyer":{"type":"relation","settings":{"required":true}}},"relations":{"buyer":{"targets":["Customer"]}}}`)},
	})
	ctx := t.Context()
	type vals = map[string]any
	const obj = "Customer"
	keeper := fCreate(t, repo, admin, obj, vals{"name": "Main"})
	old := fCreate(t, repo, admin, obj, vals{"name": "Duplicate", "email": "a@example.test"})
	fCreate(t, repo, admin, obj, vals{"name": "Unrelated", "email": "other@example.test"})
	order := fCreate(t, repo, admin, "Order", vals{"name": "purchase", "buyerId": old.ID})
	current := func(obj, id string) records.Row {
		row, err := repo.Get(ctx, admin, obj, id)
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	old = current(obj, old.ID)
	cmd := records.MergeCommand{Source: records.VersionedID{ID: old.ID, Version: old.Version}, Target: records.VersionedID{ID: keeper.ID, Version: keeper.Version}, Values: vals{"email": "a@example.test"}}
	preview, err := repo.Merge(ctx, admin, obj, cmd)
	if err != nil || preview.Applied || preview.Linked != 1 || preview.Source.ID != old.ID || preview.Target.ID != keeper.ID {
		t.Fatal(preview, err)
	}
	unchanged := func() {
		if current(obj, old.ID).Version != old.Version || current(obj, keeper.ID).Version != keeper.Version || current("Order", order.ID).Values["buyerId"] != old.ID {
			t.Fatal("partial merge")
		}
	}
	unchanged()
	cmd.Confirm = true
	cmd.Source.Version++
	if _, err := repo.Merge(ctx, admin, obj, cmd); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
	cmd.Source.Version--
	cmd.Values["email"] = "other@example.test"
	if _, err := repo.Merge(ctx, admin, obj, cmd); err == nil {
		t.Fatal("accepted collision")
	}
	unchanged()
	cmd.Values["email"] = "a@example.test"
	result, err := repo.Merge(ctx, admin, obj, cmd)
	if err != nil || !result.Applied || result.Linked != 1 || result.Target.Values["email"] != "a@example.test" || result.Target.Values["name"] != "Main" || current("Order", order.ID).Values["buyerId"] != keeper.ID {
		t.Fatal(result, err)
	}
	trash, err := repo.GetTrash(ctx, admin, obj, old.ID)
	if err != nil || trash.Values["email"] != "a@example.test" {
		t.Fatal(trash, err)
	}
	if _, err := repo.Restore(ctx, admin, obj, old.ID, trash.Version); !errors.Is(err, records.ErrRestoreUnique) {
		t.Fatal(err)
	}
	cmd.Target.Version = result.Target.Version
	cmd.Source.Version = trash.Version
	cmd.Values = vals{"name": "From trash"}
	result, err = repo.Merge(ctx, admin, obj, cmd)
	if err != nil || result.Target.Values["name"] != "From trash" {
		t.Fatal(result, err)
	}
	if after, err := repo.GetTrash(ctx, admin, obj, old.ID); err != nil || after.Version != trash.Version {
		t.Fatal(after, err)
	}
}
