package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestPreviewAndSaveRejectContradictoryInverseReplacements(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Container.json": {Data: []byte(`{"fields":{"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"],"inverseOf":"owner"}}}`)},
		"definition/objects/Item.json":      {Data: []byte(`{"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["Container"]}}}`)},
	})
	root := records.Node{Object: "Container", ID: records.NewID()}
	child := records.Node{Object: "Item", ID: records.NewID(), Values: map[string]any{"name": "item", "ownerId": nil}}
	root.Values = map[string]any{"name": "container", "items": []any{map[string]any{"id": child.ID}}}
	target := records.Ref{Object: root.Object, ID: root.ID}
	assertPreviewAndSaveIssue(t, repo, admin, root, []records.Node{child}, map[records.Ref]map[string]any{target: root.Values},
		records.FieldError{Object: child.Object, ID: child.ID, Field: "owner", Code: "conflicting_relation"})

	root.Values["name"] = nil
	issues, err := repo.PreviewDraft(t.Context(), admin, root, []records.Node{child}, map[records.Ref]map[string]any{target: root.Values})
	if err != nil || len(issues) != 2 || issues[0].Field != "name" || issues[0].Code != "required" || issues[1].Code != "conflicting_relation" {
		t.Fatalf("want independent scalar and relation issues, got %+v, %v", issues, err)
	}
}

func TestPreviewExplicitUniqueInverseReplacementAgreesWithFinalSave(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Container.json": {Data: []byte(`{"fields":{"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"],"inverseOf":"owner"}}}`)},
		"definition/objects/Item.json":      {Data: []byte(`{"fields":{"owner":{"type":"relation","settings":{"unique":true}}},"relations":{"owner":{"targets":["Container"]}}}`)},
	})
	ctx := t.Context()
	add := func(obj string, values map[string]any) records.Row {
		t.Helper()
		r, err := repo.Create(ctx, admin, obj, records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	u := add("Container", map[string]any{"name": "container"})
	a := add("Item", map[string]any{"name": "old", "ownerId": u.ID})
	u, err := repo.Get(ctx, admin, "Container", u.ID)
	if err != nil {
		t.Fatal(err)
	}
	b := records.Node{Object: "Item", ID: records.NewID(), Values: map[string]any{"name": "new", "ownerId": u.ID}}
	container := records.Node{Object: "Container", ID: u.ID, Version: u.Version, Values: map[string]any{"items": []any{map[string]any{"id": b.ID}}}}
	selected := map[records.Ref]map[string]any{
		{Object: b.Object, ID: b.ID}:                 b.Values,
		{Object: container.Object, ID: container.ID}: container.Values,
	}
	problems, err := repo.PreviewDraft(ctx, admin, b, []records.Node{container}, selected)
	if err != nil || len(problems) != 0 {
		t.Fatalf("explicit inverse releases old owner, got %v, %v", problems, err)
	}
	before, err := repo.Get(ctx, admin, "Item", a.ID)
	if err != nil || before.Version != a.Version || before.Values["ownerId"] != u.ID {
		t.Fatal("preview moved the FK", before, err)
	}
	if _, err := repo.Create(ctx, admin, b.Object, records.Change{ID: b.ID, Values: b.Values, Related: []records.Node{container}}); err != nil {
		t.Fatal("final save diverged from preview", err)
	}
	// Deleted owners no longer belong to the inverse membership, yet their
	// retained physical row still holds the unique FK. It cannot be released
	// by a replacement on a collection that no longer contains it.
	saved, err := repo.Get(ctx, admin, b.Object, b.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err = repo.Delete(ctx, admin, b.Object, b.ID, saved.Version); err != nil {
		t.Fatal(err)
	}
	u, err = repo.Get(ctx, admin, container.Object, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	b.ID = records.NewID()
	container.Version = u.Version
	container.Values = map[string]any{"items": []any{map[string]any{"id": b.ID}}}
	selected = map[records.Ref]map[string]any{{Object: b.Object, ID: b.ID}: b.Values}
	problems, err = repo.PreviewDraft(ctx, admin, b, []records.Node{container}, selected)
	if err != nil || len(problems) != 1 || problems[0].ID != b.ID || problems[0].Field != "owner" || problems[0].Code != "relation_occupied" {
		t.Fatal("retained FK was incorrectly assumed releasable", problems, err)
	}
}

func TestPreviewRejectsMovingAnOccupiedInverseWithoutRelease(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Container.json": {Data: []byte(`{"fields":{"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"],"inverseOf":"owner"}}}`)},
		"definition/objects/Item.json":      {Data: []byte(`{"fields":{"owner":{"type":"relation","settings":{"unique":true}}},"relations":{"owner":{"targets":["Container"]}}}`)},
	})
	parent := fCreate(t, repo, admin, "Container", map[string]any{"name": "original"})
	item := fCreate(t, repo, admin, "Item", map[string]any{"name": "item", "ownerId": parent.ID})
	root := records.Node{Object: "Container", ID: records.NewID(), Values: map[string]any{
		"name": "new", "items": []any{map[string]any{"id": item.ID}},
	}}
	ref := records.Ref{Object: root.Object, ID: root.ID}
	want := records.FieldError{Object: ref.Object, ID: ref.ID, Field: "items", Code: "relation_occupied"}
	assertPreviewAndSaveIssue(t, repo, admin, root, nil, map[records.Ref]map[string]any{ref: root.Values}, want)
}

func TestPreviewRejectsClearingAnImplicitlyEmptiedRequiredRelation(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Container.json": {Data: []byte(`{"fields":{"items":{"type":"relation_many","settings":{"required":true}}},"relations":{"items":{"targets":["Item"],"inverseOf":"owner"}}}`)},
		"definition/objects/Item.json":      {Data: []byte(`{"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["Container"]}}}`)},
	})
	ctx := t.Context()
	parent, child := records.NewID(), records.NewID()
	_, err := repo.Create(ctx, admin, "Container", records.Change{ID: parent, Values: map[string]any{
		"name": "original", "items": []any{map[string]any{"id": child}},
	}, Related: []records.Node{{Object: "Item", ID: child, Values: map[string]any{"name": "item"}}}})
	if err != nil {
		t.Fatal(err)
	}
	item := records.Node{Object: "Item", ID: child, Version: 1, Values: map[string]any{"ownerId": nil}}
	ref := records.Ref{Object: item.Object, ID: item.ID}
	want := records.FieldError{Object: "Container", ID: parent, Field: "items", Code: "required"}
	assertPreviewAndSaveIssue(t, repo, admin, item, nil, map[records.Ref]map[string]any{ref: item.Values}, want)
}

func fCreate(t *testing.T, repo records.Repository, actor iam.Principal, object string, values map[string]any) records.Row {
	t.Helper()
	row, err := repo.Create(t.Context(), actor, object, records.Change{Values: values})
	if err != nil {
		t.Fatal(err)
	}
	return row
}

func assertPreviewAndSaveIssue(t *testing.T, repo *RecordRepository, actor iam.Principal, root records.Node, related []records.Node, selected map[records.Ref]map[string]any, want records.FieldError) {
	t.Helper()
	ctx := t.Context()
	issues, err := repo.PreviewDraft(ctx, actor, root, related, selected)
	if err != nil || len(issues) != 1 || issues[0].Object != want.Object || issues[0].ID != want.ID || issues[0].Field != want.Field || issues[0].Code != want.Code {
		t.Errorf("preview issues=%+v err=%v, want %+v", issues, err, want)
	}
	cmd := records.Change{ID: root.ID, Version: root.Version, Values: root.Values, Related: related}
	if root.Version == 0 {
		_, err = repo.Create(ctx, actor, root.Object, cmd)
	} else {
		cmd.ID = ""
		_, err = repo.Update(ctx, actor, root.Object, root.ID, cmd)
	}
	issues = records.ValidationIssues(err)
	if len(issues) != 1 || issues[0].Object != want.Object || issues[0].ID != want.ID || issues[0].Field != want.Field || issues[0].Code != want.Code {
		t.Fatalf("save issues=%+v err=%v, want %+v", issues, err, want)
	}
}

func TestPreviewRejectsReplacementOfHiddenMembers(t *testing.T) {
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Box.json":  {Data: []byte(`{"fields":{"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"]}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{}`)},
	})
	ctx := t.Context()
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "writer", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Writer", "key": "writer", "users": []any{map[string]any{"id": actor.SubjectID}},
	})
	for object, grants := range map[string][]records.RoleGrant{
		"Box": {
			{RoleID: role.ID, Action: "read", Scope: "all"},
			{RoleID: role.ID, Action: "update", Scope: "all"},
			{RoleID: role.ID, Action: "relate", Scope: "all"},
		},
		"Item": {
			{RoleID: role.ID, Action: "read", Scope: "own"},
			{RoleID: role.ID, Action: "create", Scope: "all"},
		},
	} {
		if err := repo.publishACL(ctx, admin, object, records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	hidden := fCreate(t, repo, admin, "Item", map[string]any{"name": "hidden"})
	visible := fCreate(t, repo, actor, "Item", map[string]any{"name": "visible"})
	box := fCreate(t, repo, admin, "Box", map[string]any{
		"name": "box", "items": []any{map[string]any{"id": hidden.ID}},
	})
	root := records.Node{Object: "Box", ID: box.ID, Version: box.Version, Values: map[string]any{
		"items": []any{map[string]any{"id": visible.ID}},
	}}
	ref := records.Ref{Object: root.Object, ID: root.ID}
	if issues, err := repo.PreviewDraft(ctx, actor, root, nil, map[records.Ref]map[string]any{ref: root.Values}); !errors.Is(err, records.ErrNotFound) || len(issues) != 0 {
		t.Errorf("preview issues=%+v err=%v, want not found without diagnostics", issues, err)
	}
	if _, err := repo.Update(ctx, actor, root.Object, root.ID, records.Change{Version: root.Version, Values: root.Values}); !errors.Is(err, records.ErrNotFound) {
		t.Fatalf("save err=%v, want not found", err)
	}
}

func TestInspectDraftDoesNotExposeAStaleNodeAfterFieldAccessRevoked(t *testing.T) {
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{"fields":{"next":{"type":"relation"}},"relations":{"next":{"targets":["Note"]}}}`)},
	})
	ctx := t.Context()
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "writer", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Writer", "key": "writer", "users": []any{map[string]any{"id": actor.SubjectID}},
	})
	grants := []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all"},
		{RoleID: role.ID, Action: "create", Scope: "all"},
		{RoleID: role.ID, Action: "update", Scope: "all"},
		{RoleID: role.ID, Action: "relate", Scope: "all"},
	}
	publish := func() {
		t.Helper()
		if err := repo.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	publish()
	saved := fCreate(t, repo, admin, "Note", map[string]any{"name": "original"})
	root := records.Node{Object: "Note", ID: records.NewID(), Values: map[string]any{"nextId": saved.ID}}
	related := []records.Node{{Object: "Note", ID: saved.ID, Version: saved.Version, Values: map[string]any{"name": "draft"}}}
	if _, err := repo.Update(ctx, admin, "Note", saved.ID, records.Change{Version: saved.Version, Values: map[string]any{"name": "concurrent"}}); err != nil {
		t.Fatal(err)
	}
	if conflicts, err := repo.InspectDraft(ctx, actor, root, related); err != nil || len(conflicts) != 1 {
		t.Fatalf("authorized conflict = %+v, %v", conflicts, err)
	}
	grants[0].AttributeAccess = map[string]metadata.AccessLevel{"name": metadata.AccessNone}
	publish()
	if conflicts, err := repo.InspectDraft(ctx, actor, root, related); !errors.Is(err, records.ErrForbidden) || len(conflicts) != 0 {
		t.Fatalf("revoked conflict = %+v, %v", conflicts, err)
	}
}

func TestInspectDraftDoesNotAuthorizeChangesToConcurrentInverseMembers(t *testing.T) {
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Box.json":  {Data: []byte(`{"fields":{"items":{"type":"relation_many"},"next":{"type":"relation"}},"relations":{"items":{"targets":["Item"],"inverseOf":"owner"},"next":{"targets":["Box"]}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["Box"]}}}`)},
	})
	ctx := t.Context()
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "writer", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Writer", "key": "writer", "users": []any{map[string]any{"id": actor.SubjectID}},
	})
	for object, grants := range map[string][]records.RoleGrant{
		"Box": {
			{RoleID: role.ID, Action: "read", Scope: "all"},
			{RoleID: role.ID, Action: "create", Scope: "all"},
			{RoleID: role.ID, Action: "update", Scope: "all"},
			{RoleID: role.ID, Action: "relate", Scope: "all"},
		},
		"Item": {
			{RoleID: role.ID, Action: "read", Scope: "own"},
			{RoleID: role.ID, Action: "create", Scope: "all"},
			{RoleID: role.ID, Action: "update", Scope: "own"},
			{RoleID: role.ID, Action: "relate", Scope: "own"},
		},
	} {
		if err := repo.publishACL(ctx, admin, object, records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	box := fCreate(t, repo, admin, "Box", map[string]any{"name": "existing"})
	root := records.Node{Object: "Box", ID: records.NewID(), Values: map[string]any{"name": "pending", "nextId": box.ID}}
	related := []records.Node{{Object: "Box", ID: box.ID, Version: box.Version, Values: map[string]any{"items": []any{}}}}
	if conflicts, err := repo.InspectDraft(ctx, actor, root, related); err != nil || len(conflicts) != 0 {
		t.Fatalf("initial inspect = %+v, %v", conflicts, err)
	}
	fCreate(t, repo, admin, "Item", map[string]any{"name": "concurrent hidden member", "ownerId": box.ID})
	if conflicts, err := repo.InspectDraft(ctx, actor, root, related); err != nil || len(conflicts) != 1 || conflicts[0].ID != box.ID {
		t.Fatalf("stale inspect = %+v, %v", conflicts, err)
	}
}
