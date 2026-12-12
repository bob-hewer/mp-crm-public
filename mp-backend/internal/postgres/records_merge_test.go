package postgres

import (
	"context"
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
)

func TestMergeMovesRequiredLinksAndReclaimsKeyAtomically(t *testing.T) {
	repo, pool, admin := recordFixture(t, fstest.MapFS{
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
	if _, err := repo.GetTrash(ctx, admin, obj, old.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	if _, err := repo.Get(ctx, admin, obj, old.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	var count int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM "+recordMerges+" WHERE object_key=$1 AND source_id=$2 AND target_id=$3 AND linked=1", obj, old.ID, keeper.ID).Scan(&count); err != nil || count != 1 {
		t.Fatal(count, err)
	}
}

func mergeID(r records.Row) records.VersionedID {
	return records.VersionedID{ID: r.ID, Version: r.Version}
}

func TestMergeChecksFinalStateAndPreservesAddressedErrors(t *testing.T) {
	r, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Customer.json": {Data: []byte(`{"fields":{"active":{"type":"boolean"},"orders":{"type":"relation_many"}},"relations":{"orders":{"targets":["Order"],"inverseOf":"buyer"}}}`)},
		"definition/objects/Order.json":    {Data: []byte(`{"fields":{"buyer":{"type":"relation","settings":{"required":true,"filters":{"Customer":[{"field":"active","op":"eq","value":true}]}}}},"relations":{"buyer":{"targets":["Customer"],"cascadeDelete":true}}}`)},
	})
	ctx := t.Context()
	type vals = map[string]any
	left := fCreate(t, r, admin, "Customer", vals{"name": "old", "active": false})
	right := fCreate(t, r, admin, "Customer", vals{"name": "new", "active": true})
	order := fCreate(t, r, admin, "Order", vals{"name": "child", "buyerId": right.ID})
	right, err := r.Get(ctx, admin, "Customer", right.ID)
	if err != nil {
		t.Fatal(err)
	}
	cmd := records.MergeCommand{Source: mergeID(right), Target: mergeID(left), Confirm: true}
	_, err = r.Merge(ctx, admin, "Customer", cmd)
	issues := records.ValidationIssues(err)
	if len(issues) != 1 || issues[0].ID != order.ID || issues[0].Field != "buyer" || issues[0].Code != "relation_filtered" || len(issues[0].CausedBy) != 1 || issues[0].CausedBy[0].Action != "merge" {
		t.Fatal(err, issues)
	}
	if unchanged, err := r.Get(ctx, admin, "Order", order.ID); err != nil || unchanged.Values["buyerId"] != right.ID {
		t.Fatal(unchanged, err)
	}
	before, committed := 0, 0
	r = r.WithGraphRules(records.GraphRules{
		BeforeSave: func(_ context.Context, _ access.Principal, g *records.Graph) error {
			before++
			if len(g.Records()) != 2 || g.Root().Assignments()["active"] != true {
				t.Fatal("hook saw an intermediate graph")
			}
			return nil
		},
		Committed: func(_ access.Principal, _ records.Ref) { committed++ },
	})
	cmd.Values = vals{"active": true}
	result, err := r.Merge(ctx, admin, "Customer", cmd)
	if err != nil || result.Target.Values["active"] != true || result.Target.Version != left.Version+1 || before != 1 || committed != 1 {
		t.Fatal(result, err, before, committed)
	}
	if moved, err := r.Get(ctx, admin, "Order", order.ID); err != nil || moved.Values["buyerId"] != left.ID || moved.Version != order.Version+1 {
		t.Fatal(moved, err)
	}
}

func TestMergeSuggestsOnlyCompleteBlankFieldsAndNormalizesOrientation(t *testing.T) {
	r, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Customer.json": {Data: []byte(`{"fields":{"qty":{"type":"integer"},"active":{"type":"boolean"},"amount":{"type":"currency"},"email":{"type":"email"},"memo":{"type":"short_text"},"links":{"type":"relation_many"},"total":{"type":"expression","settings":{"expressionTemplate":{"source":"{qty} * 2"}}}},"relations":{"links":{"targets":["Customer"]}}}`)},
	})
	ctx := t.Context()
	type vals = map[string]any
	left := fCreate(t, r, admin, "Customer", vals{"name": "old", "active": false, "qty": 0})
	other := fCreate(t, r, admin, "Customer", vals{"name": "other"})
	right := fCreate(t, r, admin, "Customer", vals{"name": "new", "active": true, "qty": 1, "email": "test@example.com", "amountValue": "100", "amountCurrency": "RUB", "links": []any{vals{"id": other.ID}}})
	cmd := records.MergeCommand{Source: mergeID(left), Target: mergeID(right)}
	preview, err := r.Merge(ctx, admin, "Customer", cmd)
	values := preview.SuggestedValues
	if err != nil || preview.Target.ID != left.ID || preview.Source.ID != right.ID || len(values) != 4 || values["email"] != "test@example.com" || values["amountValue"] != "100" || values["amountCurrency"] != "RUB" {
		t.Fatal(preview, err)
	}
	if link := values["links"].([]any)[0].(vals); len(link) != 1 || link["id"] != other.ID {
		t.Fatal(link)
	}
	cmd.Confirm = true
	if _, err = r.Merge(ctx, admin, "Customer", cmd); !errors.Is(err, records.ErrConflict) {
		t.Fatal(err)
	}
	cmd.Source, cmd.Target = cmd.Target, cmd.Source
	result, err := r.Merge(ctx, admin, "Customer", cmd)
	if err != nil || result.Target.Values["name"] != "old" || result.Target.Values["qty"] != int64(0) || result.Target.Values["active"] != false || result.Target.Values["email"] != "test@example.com" {
		t.Fatal(result, err)
	}
}

func TestMergeTransfersDormantLinksWithoutRestoringOwners(t *testing.T) {
	r, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Customer.json": {Data: []byte(`{"fields":{"email":{"type":"email"}}}`)},
		"definition/objects/Order.json":    {Data: []byte(`{"fields":{"buyer":{"type":"relation","settings":{"required":true}},"customers":{"type":"relation_many"}},"relations":{"buyer":{"targets":["Customer"]},"customers":{"targets":["Customer"]}}}`)},
	})
	ctx := t.Context()
	type vals = map[string]any
	left := fCreate(t, r, admin, "Customer", vals{"name": "old"})
	right := fCreate(t, r, admin, "Customer", vals{"name": "new", "email": "skip@example.com"})
	order := fCreate(t, r, admin, "Order", vals{"name": "child", "buyerId": right.ID, "customers": []any{vals{"id": right.ID}, vals{"id": left.ID}}})
	if err := r.Delete(ctx, admin, "Order", order.ID, order.Version); err != nil {
		t.Fatal(err)
	}
	result, err := r.Merge(ctx, admin, "Customer", records.MergeCommand{Source: mergeID(right), Target: mergeID(left), Confirm: true, Values: vals{}})
	if err != nil || result.Linked != 1 || result.Target.Values["email"] != nil {
		t.Fatal(result, err)
	}
	trash, err := r.GetTrash(ctx, admin, "Order", order.ID)
	if err != nil || trash.Version != order.Version+2 {
		t.Fatal(trash, err)
	}
	restored, err := r.Restore(ctx, admin, "Order", order.ID, trash.Version)
	if err != nil || restored.Values["buyerId"] != left.ID || len(restored.Values["customers"].([]any)) != 1 || restored.Values["customers"].([]any)[0].(vals)["id"] != left.ID {
		t.Fatal(restored, err)
	}
}

func TestMergePreservesDormantOutgoingLinkByDefault(t *testing.T) {
	r, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Customer.json": {Data: []byte(`{"fields":{"company":{"type":"relation"}},"relations":{"company":{"targets":["Company"]}}}`)},
		"definition/objects/Company.json":  {Data: []byte(`{"fields":{}}`)},
	})
	ctx := t.Context()
	type vals = map[string]any
	hidden := fCreate(t, r, admin, "Company", vals{"name": "old company"})
	visible := fCreate(t, r, admin, "Company", vals{"name": "new company"})
	left := fCreate(t, r, admin, "Customer", vals{"name": "old", "companyId": hidden.ID})
	right := fCreate(t, r, admin, "Customer", vals{"name": "new", "companyId": visible.ID})
	if err := r.Delete(ctx, admin, "Company", hidden.ID, hidden.Version); err != nil {
		t.Fatal(err)
	}
	left, err := r.Get(ctx, admin, "Customer", left.ID)
	if err != nil {
		t.Fatal(err)
	}
	result, err := r.Merge(ctx, admin, "Customer", records.MergeCommand{Source: mergeID(right), Target: mergeID(left), Confirm: true})
	if err != nil || len(result.SuggestedValues) != 0 || result.Target.Values["companyId"] != nil {
		t.Fatal(result, err)
	}
	if _, err := r.Restore(ctx, admin, "Company", hidden.ID, hidden.Version+1); err != nil {
		t.Fatal(err)
	}
	if restored, err := r.Get(ctx, admin, "Customer", left.ID); err != nil || restored.Values["companyId"] != hidden.ID {
		t.Fatal(restored, err)
	}
}

func TestMergeIncludesOneTrashedCard(t *testing.T) {
	for _, older := range []bool{false, true} {
		r, _, admin := recordFixture(t, fstest.MapFS{
			"definition/objects/Customer.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"email","unique":true}]}},"fields":{"email":{"type":"email"}}}`)},
			"definition/objects/Order.json":    {Data: []byte(`{"fields":{"buyer":{"type":"relation"}},"relations":{"buyer":{"targets":["Customer"]}}}`)},
		})
		ctx := t.Context()
		type vals = map[string]any
		left := fCreate(t, r, admin, "Customer", vals{"name": "old", "email": "same@example.com"})
		drop := func(row *records.Row) {
			if err := r.Delete(ctx, admin, "Customer", row.ID, row.Version); err != nil {
				t.Fatal(err)
			}
			row.Version++
		}
		if older {
			drop(&left)
		}
		email := "other@example.com"
		if older {
			email = "same@example.com"
		}
		right := fCreate(t, r, admin, "Customer", vals{"name": "new", "email": email})
		order := fCreate(t, r, admin, "Order", vals{"name": "child", "buyerId": right.ID})
		if !older {
			drop(&right)
		}
		result, err := r.Merge(ctx, admin, "Customer", records.MergeCommand{Source: mergeID(right), Target: mergeID(left), Confirm: true})
		if err != nil || result.Target.ID != left.ID || result.Linked != 1 || result.Target.Values["email"] != "same@example.com" || result.TargetWasTrashed != older || result.SourceWasTrashed == older {
			t.Fatal(older, result, err)
		}
		if moved, err := r.Get(ctx, admin, "Order", order.ID); err != nil || moved.Values["buyerId"] != left.ID {
			t.Fatal(moved, err)
		}
		if _, err := r.GetTrash(ctx, admin, "Customer", right.ID); !errors.Is(err, records.ErrNotFound) {
			t.Fatal(err)
		}
	}
}
