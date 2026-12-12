package postgres

import (
	"errors"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestMergeLinksPersistsOnePatchPerOwner(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json":  {Data: []byte(`{"fields":{"entries":{"type":"relation_many"}},"relations":{"entries":{"targets":["Entry"],"inverseOf":"folder"}}}`)},
		"definition/objects/Project.json": {Data: []byte(`{"fields":{}}`)},
		"definition/objects/Entry.json": {Data: []byte(`{
 "fields":{"folder":{"type":"relation","settings":{"required":true}},"parent":{"type":"parent"},"folders":{"type":"relation_many"},"links":{"type":"parent_many"}},
 "relations":{"folder":{"targets":["Folder"]},"parent":{"targets":["Folder","Project"]},"folders":{"targets":["Folder"]},"links":{"targets":["Folder","Project"]}}
 }`)},
	})
	type values = map[string]any
	source := fCreate(t, repo, admin, "Folder", values{"name": "old"})
	target := fCreate(t, repo, admin, "Folder", values{"name": "new"})
	other := fCreate(t, repo, admin, "Project", values{"name": "another"})
	entry := fCreate(t, repo, admin, "Entry", values{
		"name": "required", "folderId": source.ID, "parentId": source.ID, "parentParentType": "Folder",
		"folders": []any{values{"id": source.ID}, values{"id": target.ID}},
		"links":   []any{values{"id": source.ID, "parentType": "Folder"}, values{"id": other.ID, "parentType": "Project"}},
	})
	removed := fCreate(t, repo, admin, "Entry", values{"name": "removed", "folderId": source.ID})
	if err := repo.Delete(ctx, admin, "Entry", removed.ID, removed.Version); err != nil {
		t.Fatal(err)
	}
	err := repo.runMutation(ctx, admin, "Folder", func(tx *recordTx) error {
		nodes, err := tx.mergeLinks("Folder", source.ID, target.ID, &mergePlan{})
		if err != nil {
			return err
		}
		if len(nodes) != 1 || nodes[0].ID != entry.ID || nodes[0].Object != "Entry" || nodes[0].Version != entry.Version || len(nodes[0].Values) != 5 {
			t.Fatalf("wrong related patch: %+v", nodes)
		}
		pinned := RecordRepository{transaction: tx}
		_, err = pinned.Update(ctx, admin, "Folder", target.ID, records.Change{Version: target.Version, Values: values{"name": "merged"}, Related: nodes})
		if err != nil {
			return err
		}
		ref := records.Ref{Object: "Entry", ID: entry.ID}
		survivor := records.Ref{Object: "Folder", ID: target.ID}
		for _, field := range []string{"folder", "parent", "folders", "links"} {
			got, err := tx.members(ref, field)
			if err != nil {
				return err
			}
			want := []records.Ref{survivor}
			if field == "links" {
				want = append(want, records.Ref{Object: "Project", ID: other.ID})
			}
			if !slices.Equal(got, want) {
				t.Fatalf("wrong %s: %v", field, got)
			}
		}
		deletedLinks, err := tx.members(records.Ref{Object: "Entry", ID: removed.ID}, "folder")
		if err != nil {
			return err
		}
		if len(deletedLinks) != 1 || deletedLinks[0].ID != source.ID {
			t.Fatalf("trashed owner was changed: %v", deletedLinks)
		}
		version, err := tx.recordVersion(records.Ref{Object: "Folder", ID: source.ID}, false)
		if err != nil {
			return err
		}
		return tx.changeTrash("Folder", "delete", map[string]int64{source.ID: version})
	})
	if err != nil {
		t.Fatal(err)
	}
	got, err := repo.Get(ctx, admin, "Entry", entry.ID)
	if err != nil || got.Version != entry.Version+1 || got.Values["folderId"] != target.ID || got.Values["parentParentType"] != "Folder" || got.Values["name"] != "required" {
		t.Fatal(got, err)
	}
}

func TestMergeLinksRefusesUnsafeTransfers(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{"fields":{"previous":{"type":"relation"}},"relations":{"previous":{"targets":["Folder"]}}}`)},
		"definition/objects/Entry.json":  {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"folder","unique":true}]}},"fields":{"folder":{"type":"relation"}},"relations":{"folder":{"targets":["Folder"]}}}`)},
	})
	type values = map[string]any
	source := fCreate(t, repo, admin, "Folder", values{"name": "source"})
	target := fCreate(t, repo, admin, "Folder", values{"name": "target"})
	blocked := func(src, dst string) {
		t.Helper()
		err := repo.run(ctx, admin, func(tx *recordTx) error {
			nodes, err := tx.mergeLinks("Folder", src, dst, &mergePlan{})
			if len(nodes) > 0 {
				t.Fatal("partial result", nodes)
			}
			return err
		})
		if !errors.Is(err, records.ErrConflict) {
			t.Fatalf("unsafe merge: %v", err)
		}
	}
	self := fCreate(t, repo, admin, "Folder", values{"name": "self", "previousId": source.ID})
	blocked(source.ID, self.ID)
	fCreate(t, repo, admin, "Entry", values{"name": "one", "folderId": source.ID})
	fCreate(t, repo, admin, "Entry", values{"name": "two", "folderId": target.ID})
	blocked(source.ID, target.ID)
	if err := repo.Delete(ctx, admin, "Folder", target.ID, target.Version); err != nil {
		t.Fatal(err)
	}
	blocked(target.ID, self.ID)
}

func TestMergeLinksRejectsOversizeGraphWithoutTruncation(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, typeFixture())
	sourceID := records.NewID()
	related := make([]records.Node, records.MaxRelated)
	values := map[string]any{"name": "dependent", "parentId": sourceID, "parentParentType": "Order"}
	for i := range related {
		related[i] = records.Node{ID: records.NewID(), Object: "Activity", Values: values}
	}
	if _, err := repo.Create(ctx, admin, "Order", records.Change{ID: sourceID, Values: map[string]any{"name": "duplicate"}, Related: related}); err != nil {
		t.Fatal(err)
	}
	target := fCreate(t, repo, admin, "Order", map[string]any{"name": "survivor"})
	check := func(want int, expected error) {
		t.Helper()
		err := repo.run(ctx, admin, func(tx *recordTx) error {
			nodes, err := tx.mergeLinks("Order", sourceID, target.ID, &mergePlan{})
			if len(nodes) != want {
				t.Errorf("want %d nodes, got %d", want, len(nodes))
			}
			return err
		})
		if err != expected {
			t.Fatalf("expected %v, got %v", expected, err)
		}
	}
	check(records.MaxRelated, nil)
	fCreate(t, repo, admin, "Activity", values)
	check(0, records.ErrConflict)
}

func TestMergeLinksRejectsHiddenOwnerIdentity(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, typeFixture())
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "client", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Agent", "key": "agent", "users": []any{map[string]any{"id": actor.SubjectID}}})
	source := fCreate(t, repo, admin, "Order", map[string]any{"name": "old"})
	target := fCreate(t, repo, admin, "Order", map[string]any{"name": "new"})
	fCreate(t, repo, admin, "Activity", map[string]any{"name": "hidden", "parentId": source.ID, "parentParentType": "Order"})
	grant := func(action string) records.RoleGrant {
		return records.RoleGrant{Action: action, Scope: "all", RoleID: role.ID}
	}
	if err := repo.publishACL(ctx, admin, "Order", records.ObjectACL{Grants: []records.RoleGrant{grant("read"), grant("update")}}); err != nil {
		t.Fatal(err)
	}
	for _, hidden := range []bool{true, false} {
		read := grant("read")
		if hidden {
			read.AttributeAccess = map[string]metadata.AccessLevel{"parentParentType": metadata.AccessNone}
		}
		if err := repo.publishACL(ctx, admin, "Activity", records.ObjectACL{Grants: []records.RoleGrant{read, grant("update"), grant("relate")}}); err != nil {
			t.Fatal(err)
		}
		err := repo.run(ctx, actor, func(tx *recordTx) error {
			nodes, err := tx.mergeLinks("Order", source.ID, target.ID, &mergePlan{})
			if hidden && len(nodes) != 0 || !hidden && len(nodes) != 1 {
				t.Errorf("hidden=%t: %v, %v", hidden, nodes, err)
			}
			return err
		})
		if hidden && err != records.ErrConflict || !hidden && err != nil {
			t.Fatalf("hidden=%t: %v", hidden, err)
		}
	}
}
