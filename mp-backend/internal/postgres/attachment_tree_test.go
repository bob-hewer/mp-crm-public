package postgres

import (
	"bytes"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"reflect"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/utils/jsonutil"
)

func TestAttachmentTreeOriginals(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Order.json": {Data: []byte(`{"fields":{"picture":{"type":"image"},"docs":{"type":"attachments","settings":{"label":"Documents"}},"private":{"type":"attachments","settings":{"hidden":true}},"links":{"type":"relation_many"}},"relations":{"links":{"targets":["Order"]}}}`)},
	})
	db := &Service{sessionPool: pool}
	if _, err := db.OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	_, files, _ := mirroredUploadStore(t, db, t.TempDir())
	service := storage.Attachments{Files: files, Claims: repo}
	stage := func(field, name string, b []byte) storage.Attachment {
		t.Helper()
		v, err := service.Stage(ctx, p, storage.Target{Object: "Order", Field: field, Name: name}, bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	var picture bytes.Buffer
	if err := png.Encode(&picture, image.NewRGBA(image.Rect(0, 0, 20, 20))); err != nil {
		t.Fatal(err)
	}
	photo := stage("picture", "pic.png", picture.Bytes())
	first, second := stage("docs", "a.txt", []byte("first")), stage("docs", "b.txt", nil)
	stage("docs", "unused.txt", nil)
	raw, err := json.Marshal(photo.Value)
	if err != nil {
		t.Fatal(err)
	}
	value, err := jsonutil.ParseValue(raw)
	if err != nil {
		t.Fatal(err)
	}
	row := fCreate(t, repo, p, "Order", map[string]any{"name": "Invoice", "docs": []any{second.ID, first.ID}, "picture": value})
	root := records.Ref{Object: "Order", ID: row.ID}
	page := func(q records.AttachmentTreeQuery, want []records.AttachmentTreeItem, next int) {
		t.Helper()
		out, err := repo.AttachmentTree(ctx, p, root, q)
		if err != nil || !reflect.DeepEqual(out.Items, want) || out.MaxDepth != 4 ||
			(next == 0 && out.NextOffset != nil) || (next != 0 && (out.NextOffset == nil || *out.NextOffset != next)) {
			t.Fatalf("%+v => %+v, %v", q, out, err)
		}
	}
	page(records.AttachmentTreeQuery{Limit: 2}, []records.AttachmentTreeItem{{Kind: "image", Field: "picture"}, {Kind: "attachments", Field: "docs", Label: "Documents"}}, 2)
	page(records.AttachmentTreeQuery{Limit: 2, Offset: 2}, []records.AttachmentTreeItem{{Kind: "relation", Field: "links"}}, 0)
	item := func(v storage.Attachment) records.AttachmentTreeItem {
		return records.AttachmentTreeItem{Kind: "file", ID: v.ID, Name: v.Name, Size: &v.Size}
	}
	page(records.AttachmentTreeQuery{Field: "picture"}, []records.AttachmentTreeItem{item(photo)}, 0)
	page(records.AttachmentTreeQuery{Field: "docs", Limit: 1}, []records.AttachmentTreeItem{item(second)}, 1)
	page(records.AttachmentTreeQuery{Field: "docs", Limit: 1, Offset: 1}, []records.AttachmentTreeItem{item(first)}, 0)
	page(records.AttachmentTreeQuery{Field: "docs", Offset: 2}, []records.AttachmentTreeItem{}, 0)
	for _, field := range []string{"private", "createdBy", "name"} {
		if _, err := repo.AttachmentTree(ctx, p, root, records.AttachmentTreeQuery{Field: field}); !errors.Is(err, records.ErrNotFound) {
			t.Fatalf("field %s: %v", field, err)
		}
	}
	// The receipt alone isn't enough once the record drops the file.
	if _, err := repo.Update(ctx, p, "Order", row.ID, records.Change{Version: row.Version, Values: map[string]any{"docs": []any{first.ID}}}); err != nil {
		t.Fatal(err)
	}
	page(records.AttachmentTreeQuery{Field: "docs"}, []records.AttachmentTreeItem{item(first)}, 0)
}

func TestAttachmentTreeRelationAuthorization(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Order.json":   {Data: []byte(`{"fields":{"members":{"type":"parent_many"}},"relations":{"members":{"targets":["Contact","Order"]}}}`)},
		"definition/objects/Contact.json": {Data: []byte(`{"fields":{"docs":{"type":"attachments"},"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`)},
	})
	p := discussionMember(t, r, admin, "tree.viewer")
	contact := func(name, owner string) records.Row {
		return fCreate(t, r, admin, "Contact", map[string]any{"name": name, "ownerId": owner})
	}
	closed, open, unrelated := contact("Closed", admin.SubjectID), contact("Open", p.SubjectID), contact("Other", p.SubjectID)
	second := fCreate(t, r, admin, "Order", map[string]any{"name": "Other order"})
	order := fCreate(t, r, admin, "Order", map[string]any{"name": "Root", "members": []any{
		map[string]any{"id": closed.ID, "parentType": "Contact"}, map[string]any{"id": open.ID, "parentType": "Contact"}, map[string]any{"id": second.ID, "parentType": "Order"},
	}})
	root := records.Ref{Object: "Order", ID: order.ID}
	query := records.AttachmentTreeQuery{Field: "members", Limit: 1}
	if _, err := r.AttachmentTree(ctx, p, root, query); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("missing files grant", err)
	}
	fCreate(t, r, admin, "Group", map[string]any{"name": "Tree", "roles": []any{map[string]any{"id": metadata.GeneralRoleID}}, "users": []any{map[string]any{"id": p.SubjectID}}})
	grant := func(obj, scope, owner string, denied map[string]metadata.AccessLevel) {
		t.Helper()
		policy := records.ObjectACL{OwnerField: owner, Grants: []records.RoleGrant{{RoleID: metadata.GeneralRoleID, Action: "read", Scope: scope, AttributeAccess: denied}}}
		if err := r.publishACL(ctx, admin, obj, policy); err != nil {
			t.Fatal(err)
		}
	}
	grant("Order", "all", "", nil)
	grant("Contact", "own", "owner", nil)
	out, err := r.AttachmentTree(ctx, p, root, query)
	if err != nil || !reflect.DeepEqual(out.Items, []records.AttachmentTreeItem{{Kind: "record", Object: "Contact", ID: open.ID, Name: "Open"}}) || out.NextOffset == nil || *out.NextOffset != 1 {
		t.Fatal(out, err)
	}
	query.Offset = 1
	out, err = r.AttachmentTree(ctx, p, root, query)
	if err != nil || !reflect.DeepEqual(out.Items, []records.AttachmentTreeItem{{Kind: "record", Object: "Order", ID: second.ID, Name: "Other order"}}) || out.NextOffset != nil {
		t.Fatal(out, err)
	}
	hop := func(id string) (records.AttachmentTreePage, error) {
		return r.AttachmentTree(ctx, p, root, records.AttachmentTreeQuery{Path: []records.AttachmentTreeHop{{Object: "Contact", Field: "members", ID: id}}, Field: "docs"})
	}
	if out, err := hop(open.ID); err != nil || out.Items == nil || len(out.Items) != 0 {
		t.Fatal(out, err)
	}
	for _, id := range []string{closed.ID, unrelated.ID, second.ID} {
		if _, err := hop(id); !errors.Is(err, records.ErrNotFound) {
			t.Fatalf("invalid hop %s: %v", id, err)
		}
	}
	// The same saved hop must respect a later change to the target field policy.
	limited := records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{{RoleID: metadata.GeneralRoleID, Action: "read", Scope: "own", Fields: []string{"name"}}}}
	if err := r.publishACL(ctx, admin, "Contact", limited); err != nil {
		t.Fatal(err)
	}
	if _, err := hop(open.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("hidden attachment field", err)
	}
	grant("Contact", "own", "owner", nil)
	grant("Order", "all", "", map[string]metadata.AccessLevel{"membersNames": metadata.AccessNone})
	out, err = r.AttachmentTree(ctx, p, root, records.AttachmentTreeQuery{Field: "members"})
	if err != nil || len(out.Items) != 2 || out.Items[0].Name != "" || out.Items[1].Name != "" {
		t.Fatal(out, err)
	}
	for _, key := range []string{"membersIds", "membersParentTypes"} {
		grant("Order", "all", "", map[string]metadata.AccessLevel{key: metadata.AccessNone})
		if _, err := hop(open.ID); !errors.Is(err, records.ErrNotFound) {
			t.Fatal("hidden identity", key, err)
		}
	}
	grant("Order", "all", "", nil)
	if err := r.Delete(ctx, admin, "Contact", open.ID, open.Version); err != nil {
		t.Fatal(err)
	}
	if _, err := hop(open.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("deleted contact", err)
	}
}

func TestAttachmentTreeDepthAndInverseEdges(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{"fields":{"docs":{"type":"attachments"},"parent":{"type":"relation"},"children":{"type":"relation_many"}},"relations":{"parent":{"targets":["Folder"]},"children":{"targets":["Folder"],"inverseOf":"parent"}}}`)},
	})
	top := fCreate(t, repo, p, "Folder", map[string]any{"name": "root"})
	root := records.Ref{Object: "Folder", ID: top.ID}
	child := func(parent string) records.AttachmentTreeHop {
		row := fCreate(t, repo, p, "Folder", map[string]any{"name": "folder", "parentId": parent})
		return records.AttachmentTreeHop{Object: "Folder", Field: "children", ID: row.ID}
	}
	var path []records.AttachmentTreeHop
	for parent := top.ID; len(path) < 5; {
		hop := child(parent)
		path = append(path, hop)
		parent = hop.ID
	}
	for range 11 {
		child(top.ID)
	}
	reader, tr := costReader(t, repo, pool)
	page := func(q records.AttachmentTreeQuery) records.AttachmentTreePage {
		t.Helper()
		tr.n.Store(0)
		out, err := reader.AttachmentTree(ctx, p, root, q)
		if err != nil {
			t.Fatalf("%+v => %v", q, err)
		}
		return out
	}
	page(records.AttachmentTreeQuery{Field: "children"})
	first := page(records.AttachmentTreeQuery{Field: "children", Limit: 1})
	one := tr.n.Load()
	all := page(records.AttachmentTreeQuery{Field: "children"})
	if len(first.Items) != 1 || first.NextOffset == nil || *first.NextOffset != 1 || len(all.Items) != 12 || all.NextOffset != nil || first.Items[0] != all.Items[0] || tr.n.Load() > one {
		t.Fatalf("one child: %+v, %d queries; all: %+v, %d queries", first, one, all, tr.n.Load())
	}
	if out := page(records.AttachmentTreeQuery{Field: "parent", Path: path[:1]}); out.Items == nil || len(out.Items) != 0 {
		t.Fatal("ancestor visible", out)
	}
	leaf := page(records.AttachmentTreeQuery{Path: path[:4]})
	if !reflect.DeepEqual(leaf.Items, []records.AttachmentTreeItem{{Field: "docs", Kind: "attachments"}}) {
		t.Fatal(leaf)
	}
	cycle := []records.AttachmentTreeHop{path[0], {Object: "Folder", Field: "parent", ID: top.ID}}
	for _, q := range []records.AttachmentTreeQuery{{Path: cycle}, {Path: path[:4], Field: "children"}, {Path: path[1:3]}} {
		if _, err := reader.AttachmentTree(ctx, p, root, q); !errors.Is(err, records.ErrNotFound) {
			t.Fatalf("unreachable folder %+v: %v", q, err)
		}
	}
	for _, q := range []records.AttachmentTreeQuery{{Path: path}, {Limit: 201}, {Offset: -1}} {
		if _, err := reader.AttachmentTree(ctx, p, root, q); !errors.Is(err, records.ErrInvalid) {
			t.Fatalf("invalid query %+v: %v", q, err)
		}
	}
}
