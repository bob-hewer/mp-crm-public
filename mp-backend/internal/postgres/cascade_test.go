package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestLifecycleCascade(t *testing.T) {
	c := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Order.json":   {Data: []byte(`{"fields":{"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"],"inverseOf":"order"}}}`)},
		"definition/objects/Item.json":    {Data: []byte(`{"fields":{"order":{"type":"relation","settings":{"required":true}}},"relations":{"order":{"targets":["Order"],"cascadeDelete":true}}}`)},
		"definition/objects/Project.json": {Data: []byte(`{"fields":{"orders":{"type":"relation_many"}},"relations":{"orders":{"targets":["Order"],"cascadeDelete":true}}}`)},
		"definition/objects/Line.json":    {Data: []byte(`{"fields":{"project":{"type":"relation"}},"relations":{"project":{"targets":["Project"],"cascadeDelete":true}}}`)},
	})
	type v = map[string]any
	a := fCreate(t, r, p, "Order", v{"name": "a"})
	b := fCreate(t, r, p, "Order", v{"name": "b"})
	child := fCreate(t, r, p, "Item", v{"name": "child", "orderId": a.ID})
	independent := fCreate(t, r, p, "Item", v{"name": "already removed", "orderId": a.ID})
	project := fCreate(t, r, p, "Project", v{"name": "shared", "orders": []any{v{"id": a.ID}, v{"id": b.ID}}})
	line := fCreate(t, r, p, "Line", v{"name": "line", "projectId": project.ID})
	get := func(o string, x records.Row) records.Row {
		t.Helper()
		y, e := r.Get(c, p, o, x.ID)
		if e != nil {
			t.Fatal(o, e)
		}
		return y
	}
	del := func(o string, x records.Row) {
		t.Helper()
		if e := r.Delete(c, p, o, x.ID, get(o, x).Version); e != nil {
			t.Fatal(e)
		}
	}
	trash := func(o string, x records.Row) records.TrashedRow {
		t.Helper()
		y, e := r.GetTrash(c, p, o, x.ID)
		if e != nil {
			t.Fatal(o, e)
		}
		return y
	}
	restore := func(o string, x records.Row) {
		t.Helper()
		if _, e := r.Restore(c, p, o, x.ID, trash(o, x).Version); e != nil {
			t.Fatal(e)
		}
	}
	del("Item", independent)
	a = get("Order", a)
	q, e := r.PreviewLifecycle(c, p, "Order", a.ID, "delete", a.Version)
	if e != nil || q.Total != 2 || q.Counts["Item"] != 1 || get("Order", a).Version != a.Version {
		t.Fatal(q, e)
	}
	del("Order", a)
	trash("Item", child)
	get("Project", project)
	del("Order", b)
	trash("Line", line)
	trash("Project", project)
	restore("Order", b)
	get("Line", line)
	get("Project", project)
	restore("Order", a)
	get("Item", child)
	trash("Item", independent)
	project = get("Project", project)
	if _, e = r.Update(c, p, "Project", project.ID, records.Change{Version: project.Version, Values: v{"orders": []any{}}}); e != nil {
		t.Fatal(e)
	}
	get("Project", project)
	get("Line", line)
}

func TestCascadeCycleAndRestoreCollision(t *testing.T) {
	r, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"name","unique":true}]}},"fields":{"parent":{"type":"relation"}},"relations":{"parent":{"targets":["Note"],"cascadeDelete":true}}}`)}})
	type v = map[string]any
	c := t.Context()
	a := fCreate(t, r, p, "Note", v{"name": "a"})
	b := fCreate(t, r, p, "Note", v{"name": "b", "parentId": a.ID})
	a, e := r.Update(c, p, "Note", a.ID, records.Change{Version: a.Version, Values: v{"parentId": b.ID}})
	if e != nil {
		t.Fatal(e)
	}
	if e = r.Delete(c, p, "Note", a.ID, a.Version); e != nil {
		t.Fatal(e)
	}
	fCreate(t, r, p, "Note", v{"name": "b"})
	if _, e = r.Restore(c, p, "Note", a.ID, a.Version+1); !errors.Is(e, records.ErrRestoreUnique) {
		t.Fatal(e)
	}
	for _, x := range []records.Row{a, b} {
		if _, e = r.GetTrash(c, p, "Note", x.ID); e != nil {
			t.Fatal(e)
		}
	}
}

func TestTrashSingleReplacementPreservesCollection(t *testing.T) {
	r, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"next":{"type":"relation"},"others":{"type":"relation_many"}},"relations":{"next":{"targets":["Note"]},"others":{"targets":["Note"]}}}`)}})
	c := t.Context()
	type v = map[string]any
	a := fCreate(t, r, p, "Note", v{"name": "a"})
	b := fCreate(t, r, p, "Note", v{"name": "b", "nextId": a.ID, "others": []any{v{"id": a.ID}}})
	if err := r.Delete(c, p, "Note", a.ID, a.Version); err != nil {
		t.Fatal(err)
	}
	b, e := r.Get(c, p, "Note", b.ID)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = r.Update(c, p, "Note", b.ID, records.Change{Version: b.Version, Values: v{"nextId": nil, "others": []any{}}}); e != nil {
		t.Fatal(e)
	}
	if _, e = r.Restore(c, p, "Note", a.ID, a.Version+1); e != nil {
		t.Fatal(e)
	}
	b, e = r.Get(c, p, "Note", b.ID)
	if e != nil || b.Values["nextId"] != nil || len(b.Values["others"].([]any)) != 1 {
		t.Fatal(b, e)
	}
}

func TestCascadeLastPeerOnInverse(t *testing.T) {
	r, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{"fields":{"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"],"inverseOf":"folder","cascadeDelete":true}}}`)},
		"definition/objects/Item.json":   {Data: []byte(`{"fields":{"folder":{"type":"relation"}},"relations":{"folder":{"targets":["Folder"]}}}`)},
	})
	c := t.Context()
	type v = map[string]any
	folder := fCreate(t, r, p, "Folder", v{"name": "only delete if empty"})
	a := fCreate(t, r, p, "Item", v{"name": "a", "folderId": folder.ID})
	b := fCreate(t, r, p, "Item", v{"name": "b", "folderId": folder.ID})
	if err := r.Delete(c, p, "Item", a.ID, a.Version); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Get(c, p, "Folder", folder.ID); err != nil {
		t.Fatal(err)
	}
	if err := r.Archive(c, p, "Item", b.ID, b.Version); err != nil {
		t.Fatal(err)
	}
	if _, err := r.GetTrash(c, p, "Folder", folder.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Restore(c, p, "Item", b.ID, b.Version+1); err != nil {
		t.Fatal(err)
	}
	folder, err := r.Get(c, p, "Folder", folder.ID)
	if err != nil || len(folder.Values["items"].([]any)) != 1 {
		t.Fatal(folder, err)
	}
	if _, err = r.Update(c, p, "Folder", folder.ID, records.Change{Version: folder.Version, Values: v{"items": []any{}}}); err != nil {
		t.Fatal(err)
	}
	if _, err = r.Restore(c, p, "Item", a.ID, a.Version+1); err != nil {
		t.Fatal(err)
	}
	folder, err = r.Get(c, p, "Folder", folder.ID)
	if err != nil || len(folder.Values["items"].([]any)) != 1 {
		t.Fatal(folder, err)
	}
}

func TestCascadeRequiresDependentPermission(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{}`)},
		"definition/objects/Item.json":   {Data: []byte(`{"fields":{"folder":{"type":"relation"}},"relations":{"folder":{"targets":["Folder"],"cascadeDelete":true}}}`)},
	})
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Client", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	type v = map[string]any
	role := fCreate(t, r.RecordRepository, admin, "Role", v{"key": "editor", "name": "Editor", "users": []any{v{"id": actor.SubjectID}}})
	read := records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all"}
	del := records.RoleGrant{RoleID: role.ID, Action: "delete", Scope: "all"}
	if err = r.publishACL(ctx, admin, "Folder", records.ObjectACL{Grants: []records.RoleGrant{read, del}}); err != nil {
		t.Fatal(err)
	}
	if err = r.publishACL(ctx, admin, "Item", records.ObjectACL{Grants: []records.RoleGrant{read}}); err != nil {
		t.Fatal(err)
	}
	folder := fCreate(t, r.RecordRepository, admin, "Folder", v{"name": "a"})
	item := fCreate(t, r.RecordRepository, admin, "Item", v{"name": "b", "folderId": folder.ID})
	if _, err = r.Get(ctx, actor, "Folder", folder.ID); err != nil {
		t.Fatal(err)
	}
	impact, err := r.PreviewLifecycle(ctx, actor, "Folder", folder.ID, "delete", folder.Version)
	if !errors.Is(err, records.ErrForbidden) || impact.Total != 0 || len(impact.Counts) != 0 {
		t.Fatal(impact, err)
	}
	if err = r.Delete(ctx, actor, "Folder", folder.ID, folder.Version); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if after, err := r.Get(ctx, admin, "Folder", folder.ID); err != nil || after.Version != folder.Version {
		t.Fatal(after, err)
	}
	if after, err := r.Get(ctx, admin, "Item", item.ID); err != nil || after.Version != item.Version || after.Values["folderId"] != folder.ID {
		t.Fatal(after, err)
	}
}
