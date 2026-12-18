package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestTrashLifecycleAndRecalculation(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Vehicle.json": {Data: []byte(`{"fields":{"permit":{"type":"relation"},"permitCopy":{"type":"lookup","settings":{"materialized":true,"calculation":{"path":"permit.name"}}}},"relations":{"permit":{"targets":["Permit"],"inverseOf":"vehicle"}}}`)},
		"definition/objects/Permit.json":  {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"vehicle","unique":true}]}},"fields":{"vehicle":{"type":"relation"}},"relations":{"vehicle":{"targets":["Vehicle"]}}}`)},
	})
	vehicle := fCreate(t, repo, p, "Vehicle", map[string]any{"name": "Car"})
	permit := fCreate(t, repo, p, "Permit", map[string]any{"name": "Red", "vehicleId": vehicle.ID})
	if _, err := repo.GetTrash(ctx, p, "Permit", permit.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	if err := repo.Purge(ctx, p, "Permit", permit.ID, permit.Version); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("purged active record", err)
	}
	if err := repo.Archive(ctx, p, "Permit", permit.ID, permit.Version); err != nil {
		t.Fatal(err)
	}
	trash, err := repo.GetTrash(ctx, p, "Permit", permit.ID)
	if err != nil || trash.DeletedAt.IsZero() || trash.Version != permit.Version+1 || trash.Values["vehicleName"] != "Car" {
		t.Fatal(trash, err)
	}
	if _, err := repo.Get(ctx, p, "Permit", permit.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	hidden, err := repo.Get(ctx, p, "Vehicle", vehicle.ID)
	if err != nil || hidden.Values["permitCopy"] != nil {
		t.Fatal(hidden, err)
	}
	if _, err := repo.Restore(ctx, p, "Permit", permit.ID, permit.Version); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
	restored, err := repo.Restore(ctx, p, "Permit", permit.ID, trash.Version)
	if err != nil || restored.Version != trash.Version+1 || restored.Values["vehicleId"] != vehicle.ID {
		t.Fatal(restored, err)
	}
	live, err := repo.Get(ctx, p, "Vehicle", vehicle.ID)
	if err != nil || live.Values["permitCopy"] != "Red" || live.Version != hidden.Version+1 {
		t.Fatal(live, err)
	}
	if _, err := repo.Restore(ctx, p, "Permit", permit.ID, restored.Version); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	if err := repo.Delete(ctx, p, "Permit", permit.ID, restored.Version); err != nil {
		t.Fatal(err)
	}
	if err := repo.Purge(ctx, p, "Permit", permit.ID, trash.Version); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
	if err := repo.Purge(ctx, p, "Permit", permit.ID, restored.Version+1); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.GetTrash(ctx, p, "Permit", permit.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	fCreate(t, repo, p, "Permit", map[string]any{"name": "Blue", "vehicleId": vehicle.ID})
}

func TestTrashRestoreRequiredReference(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{}`)},
		"definition/objects/Entry.json":  {Data: []byte(`{"fields":{"folder":{"type":"relation","settings":{"required":true}}},"relations":{"folder":{"targets":["Folder"]}}}`)},
	})
	parent := fCreate(t, repo, p, "Folder", map[string]any{"name": "folder"})
	child := fCreate(t, repo, p, "Entry", map[string]any{"name": "entry", "folderId": parent.ID})
	if err := repo.Archive(ctx, p, "Folder", parent.ID, parent.Version); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("orphaned required child", err)
	}
	if err := repo.Delete(ctx, p, "Entry", child.ID, child.Version); err != nil {
		t.Fatal(err)
	}
	if err := repo.Delete(ctx, p, "Folder", parent.ID, parent.Version); err != nil {
		t.Fatal(err)
	}
	if err := repo.Purge(ctx, p, "Folder", parent.ID, parent.Version+1); !errors.Is(err, records.ErrInUse) {
		t.Fatal("orphaned required tombstone", err)
	}
	if _, err := repo.Restore(ctx, p, "Entry", child.ID, child.Version+1); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("restored broken child", err)
	}
	if _, err := repo.Restore(ctx, p, "Folder", parent.ID, parent.Version+1); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Restore(ctx, p, "Entry", child.ID, child.Version+1); err != nil {
		t.Fatal(err)
	}
}

func TestTrashPurgePolymorphicLinks(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, typeFixture())
	order := fCreate(t, repo, p, "Order", map[string]any{"name": "order"})
	project := fCreate(t, repo, p, "Project", map[string]any{"name": "project"})
	row := fCreate(t, repo, p, "Activity", map[string]any{"name": "A", "parentId": order.ID, "parentParentType": "Order", "links": []any{map[string]any{"id": order.ID, "parentType": "Order"}, map[string]any{"id": project.ID, "parentType": "Project"}}})
	if err := repo.Delete(ctx, p, "Order", order.ID, order.Version); err != nil {
		t.Fatal(err)
	}
	if err := repo.Purge(ctx, p, "Order", order.ID, order.Version+1); err != nil {
		t.Fatal(err)
	}
	var left bool
	if err := pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+accountIdentities+" WHERE id=$1) OR EXISTS(SELECT FROM "+lifecycle+" WHERE id=$1)", order.ID).Scan(&left); err != nil || left {
		t.Fatal(left, err)
	}
	updated, err := repo.Get(ctx, p, "Activity", row.ID)
	if err != nil || updated.Values["parentId"] != nil || len(updated.Values["links"].([]any)) != 1 {
		t.Fatal(updated, err)
	}
	if err := repo.Delete(ctx, p, "Activity", row.ID, updated.Version); err != nil {
		t.Fatal(err)
	}
	if err := repo.Purge(ctx, p, "Activity", row.ID, updated.Version+1); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Get(ctx, p, "Project", project.ID); err != nil {
		t.Fatal(err)
	}
}

func TestTrashAuthorizedBeforePaginationAndMutation(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`)}})
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Client", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Agent", "key": "agent", "users": []any{map[string]any{"id": actor.SubjectID}}})
	policy := records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "own", Fields: []string{"name"}},
		{RoleID: role.ID, Action: "restore", Scope: "own"},
		{RoleID: role.ID, Action: "archive", Scope: "own"},
	}}
	if err := repo.publishACL(ctx, admin, "Deal", policy); err != nil {
		t.Fatal(err)
	}
	mine := fCreate(t, repo, admin, "Deal", map[string]any{"name": "Mine", "ownerId": actor.SubjectID})
	other := fCreate(t, repo, admin, "Deal", map[string]any{"name": "Hidden"})
	if err := repo.Delete(ctx, actor, "Deal", mine.ID, mine.Version); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("archive implied delete", err)
	}
	if err := repo.Archive(ctx, actor, "Deal", mine.ID, mine.Version); err != nil {
		t.Fatal(err)
	}
	if err := repo.Archive(ctx, admin, "Deal", other.ID, other.Version); err != nil {
		t.Fatal(err)
	}
	all, err := repo.ListTrash(ctx, admin, "Deal", records.ListOptions{Limit: records.MaxRequestRecords})
	if err != nil || len(all) != 2 {
		t.Fatal(all, err)
	}
	for _, row := range all {
		single, err := repo.GetTrash(ctx, admin, "Deal", row.ID)
		if err != nil || row.DeletedAt.IsZero() || !row.DeletedAt.Equal(single.DeletedAt) {
			t.Fatal(row, single, err)
		}
	}
	page, err := repo.ListTrash(ctx, actor, "Deal", records.ListOptions{Limit: 1})
	if err != nil || len(page) != 1 || page[0].ID != mine.ID || page[0].DeletedAt.IsZero() || page[0].Values["name"] != "Mine" || len(page[0].Values) != 1 {
		t.Fatal(page, err)
	}
	empty, err := repo.ListTrash(ctx, actor, "Deal", records.ListOptions{Offset: 1, Limit: records.MaxRequestRecords})
	if err != nil || len(empty) != 0 {
		t.Fatal(empty, err)
	}
	if _, err := repo.GetTrash(ctx, actor, "Deal", other.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	if _, err := repo.Restore(ctx, actor, "Deal", other.ID, other.Version); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	readonly := actor
	readonly.KeyScopes = []string{iam.RecordReadScope}
	if _, err := repo.Restore(ctx, readonly, "Deal", mine.ID, page[0].Version); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if err := repo.Purge(ctx, actor, "Deal", mine.ID, page[0].Version); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := repo.Restore(ctx, actor, "Deal", mine.ID, page[0].Version); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.ListTrash(ctx, admin, "User", records.ListOptions{Limit: 50}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("user trash", err)
	}
	if err := repo.Archive(ctx, admin, "Role", metadata.GeneralRoleID, 1); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if err := repo.Archive(ctx, admin, "Role", role.ID, role.Version); err != nil {
		t.Fatal(err)
	}
	if err := repo.Purge(ctx, admin, "Role", role.ID, role.Version+1); !errors.Is(err, records.ErrInUse) {
		t.Fatal("removed role referenced by ACL", err)
	}
	if _, err := repo.Restore(ctx, admin, "Role", role.ID, role.Version+1); err != nil {
		t.Fatal("restore of referenced role", err)
	}
}

func TestTrashBatchChangesLinkedRowsOnce(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, fstest.MapFS{"definition/objects/Pair.json": {Data: []byte(`{"fields":{"pair":{"type":"relation","settings":{"required":true}}},"relations":{"pair":{"targets":["Pair"]}}}`)}})
	a, b := records.NewID(), records.NewID()
	_, err := repo.Create(ctx, admin, "Pair", records.Change{ID: a, Values: map[string]any{"name": "A", "pairId": b}, Related: []records.Node{{Object: "Pair", ID: b, Values: map[string]any{"name": "B", "pairId": a}}}})
	if err != nil {
		t.Fatal(err)
	}
	change := func(action string, va, vb int64) error {
		_, err := repo.ApplyBatch(ctx, admin, "Pair", records.BatchCommand{Mode: "atomic", Action: action, Confirm: action == "purge", Items: []records.VersionedID{{ID: a, Version: va}, {ID: b, Version: vb}}})
		return err
	}
	if err := change("delete", 1, 2); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
	if err := change("delete", 1, 1); err != nil {
		t.Fatal(err)
	}
	if err := change("restore", 2, 2); err != nil {
		t.Fatal(err)
	}
	if err := change("archive", 3, 3); err != nil {
		t.Fatal(err)
	}
	if err := change("purge", 4, 5); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
	if err := change("purge", 4, 4); err != nil {
		t.Fatal(err)
	}
	page, err := repo.ListTrash(ctx, admin, "Pair", records.ListOptions{Limit: 10})
	if err != nil || len(page) != 0 {
		t.Fatal(page, err)
	}
}

func TestTrashRestoreValidatesNewMembershipWithoutRewritingProtectedValues(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Order.json": {Data: []byte(`{"fields":{"closed":{"type":"boolean"},"fixed":{"type":"short_text","settings":{"rules":{"editable":[{"field":"closed","op":"eq","value":true}]}}},"item":{"type":"relation","settings":{"filters":{"Item":[{"field":"valid","op":"eq","value":true}]}}}},"relations":{"item":{"targets":["Item"]}}}`)},
		"definition/objects/Item.json":  {Data: []byte(`{"fields":{"valid":{"type":"boolean"}}}`)},
	})
	item := fCreate(t, repo, admin, "Item", map[string]any{"name": "item", "valid": true})
	order := fCreate(t, repo, admin, "Order", map[string]any{"name": "order", "fixed": "protected", "itemId": item.ID})
	order, err := repo.Update(ctx, admin, "Order", order.ID, records.Change{Version: order.Version, Values: map[string]any{"closed": true}})
	if err != nil {
		t.Fatal(err)
	}
	if err := repo.Archive(ctx, admin, "Order", order.ID, order.Version); err != nil {
		t.Fatal(err)
	}
	item, err = repo.Update(ctx, admin, "Item", item.ID, records.Change{Version: item.Version, Values: map[string]any{"valid": false}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Restore(ctx, admin, "Order", order.ID, order.Version+1); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("bypassed current relation filter", err)
	}
	if _, err := repo.Update(ctx, admin, "Item", item.ID, records.Change{Version: item.Version, Values: map[string]any{"valid": true}}); err != nil {
		t.Fatal(err)
	}
	restored, err := repo.Restore(ctx, admin, "Order", order.ID, order.Version+1)
	if err != nil || restored.Values["fixed"] != "protected" {
		t.Fatal(restored, err)
	}
}

func TestTrashCompetingRestoreAndPurge(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	row := fCreate(t, repo, admin, "Note", map[string]any{"name": "Race"})
	if err := repo.Delete(ctx, admin, "Note", row.ID, row.Version); err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	restored, purged := make(chan error, 1), make(chan error, 1)
	go func() {
		<-start
		_, err := repo.Restore(ctx, admin, "Note", row.ID, row.Version+1)
		restored <- err
	}()
	go func() {
		<-start
		purged <- repo.Purge(ctx, admin, "Note", row.ID, row.Version+1)
	}()
	close(start)
	r, p := <-restored, <-purged
	if !(r == nil && errors.Is(p, records.ErrNotFound) || p == nil && errors.Is(r, records.ErrNotFound)) {
		t.Fatalf("restore=%v purge=%v", r, p)
	}
	if _, err := repo.GetTrash(ctx, admin, "Note", row.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	live, err := repo.Get(ctx, admin, "Note", row.ID)
	if r == nil && (err != nil || live.Version != row.Version+2) || p == nil && !errors.Is(err, records.ErrNotFound) {
		t.Fatal(live, err)
	}
}

// A single parent can have many independent incoming links. Neither
// invalidating nor reactivating them should issue one UPDATE per child.
func TestTrashBatchesIncomingReferences(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{"fields":{"entries":{"type":"relation_many"}},"relations":{"entries":{"targets":["Entry"],"inverseOf":"folder"}}}`)},
		"definition/objects/Entry.json":  {Data: []byte(`{"fields":{"folder":{"type":"relation"}},"relations":{"folder":{"targets":["Folder"]}}}`)},
	})
	cfg := pool.Config()
	counter := new(countRecordQueries)
	cfg.ConnConfig.Tracer = counter
	traced, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer traced.Close()
	writer := (&Service{sessionPool: traced}).Records(repo.snapshot)
	var first [2]int64
	for _, n := range []int{1, 100} {
		cmd := records.Change{ID: records.NewID(), Values: map[string]any{"name": "folder"}}
		for range n {
			cmd.Related = append(cmd.Related, records.Node{ID: records.NewID(), Object: "Entry", Values: map[string]any{"name": "item", "folderId": cmd.ID}})
		}
		folder, err := repo.Create(ctx, p, "Folder", cmd)
		if err != nil {
			t.Fatal(err)
		}
		counter.n.Store(0)
		if err := writer.Archive(ctx, p, "Folder", folder.ID, folder.Version); err != nil {
			t.Fatal(err)
		}
		archive := counter.n.Swap(0)
		restored, err := writer.Restore(ctx, p, "Folder", folder.ID, folder.Version+1)
		if err != nil || len(restored.Values["entries"].([]any)) != n {
			t.Fatal(restored, err)
		}
		restore := counter.n.Load()
		t.Logf("%d incoming references, %d archive queries, %d restore queries", n, archive, restore)
		if n == 1 {
			first = [2]int64{archive, restore}
		} else if archive > first[0]+1 || restore > first[1]+1 {
			t.Fatal("query count grows with incoming references")
		}
		row, err := repo.Get(ctx, p, "Entry", cmd.Related[n-1].ID)
		if err != nil || row.Version != 3 || row.Values["folderId"] != folder.ID {
			t.Fatal(row, err)
		}
	}
}
