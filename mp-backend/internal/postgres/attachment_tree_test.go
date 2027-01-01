package postgres

import (
	"bytes"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"reflect"
	"slices"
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
	page(records.AttachmentTreeQuery{Limit: 2, Offset: 2}, []records.AttachmentTreeItem{
		{Kind: "comments", Field: storage.CommentField}, {Kind: "relation", Field: "links"},
	}, 0)
	page(records.AttachmentTreeQuery{Field: storage.CommentField}, []records.AttachmentTreeItem{}, 0)
	item := func(v storage.Attachment) records.AttachmentTreeItem {
		return records.AttachmentTreeItem{Kind: "file", ID: v.ID, Name: v.Name, Size: &v.Size}
	}
	withTotal, err := repo.AttachmentTree(ctx, p, root, records.AttachmentTreeQuery{IncludeTotal: true})
	if err != nil || withTotal.Total == nil || *withTotal.Total != 3 {
		t.Fatal("image and original documents", withTotal, err)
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

func TestAttachmentTreeCommentFiles(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{"fields":{"owner":{"type":"relation"},"child":{"type":"relation"}},"relations":{"owner":{"targets":["User"]},"child":{"targets":["Note"]}}}`)},
	})
	viewer := discussionMember(t, repo, admin, "tree.comments")
	child := fCreate(t, repo, admin, "Note", map[string]any{"name": "Child", "ownerId": viewer.SubjectID})
	parent := fCreate(t, repo, admin, "Note", map[string]any{"name": "Root", "ownerId": admin.SubjectID, "childId": child.ID})
	root := records.Ref{Object: "Note", ID: parent.ID}
	path := []records.AttachmentTreeHop{{Field: "child", Object: "Note", ID: child.ID}}
	if _, err := repo.service.OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	_, files, _ := mirroredUploadStore(t, repo.service, t.TempDir())
	service := storage.Attachments{Files: files, Claims: repo}
	stage := func(id, name string) records.AttachmentTreeItem {
		t.Helper()
		target := storage.Target{Object: "Note", RecordID: id, Field: storage.CommentField, Name: name}
		file, err := service.Stage(ctx, admin, target, bytes.NewBufferString(name))
		if err != nil {
			t.Fatal(err)
		}
		return records.AttachmentTreeItem{Kind: "file", ID: file.ID, Name: file.Name, Size: &file.Size}
	}
	post := func(id, replyTo string, ids ...string) string {
		t.Helper()
		in := records.CommentInput{ID: records.NewID(), ReplyTo: replyTo, Attachments: ids}
		if _, err := repo.PostComment(ctx, admin, records.Ref{Object: "Note", ID: id}, in); err != nil {
			t.Fatal(err)
		}
		return in.ID
	}
	post(parent.ID, "", stage(parent.ID, "private.txt").ID)
	original := stage(child.ID, "original.txt")
	comment := post(child.ID, "", original.ID)
	a, b := stage(child.ID, "a.txt"), stage(child.ID, "b.txt")
	post(child.ID, comment, b.ID, a.ID)
	stage(child.ID, "unpublished.txt")

	query := records.AttachmentTreeQuery{Path: path, Field: storage.CommentField, Limit: 2}
	if _, err := repo.AttachmentTree(ctx, viewer, root, query); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("missing files grant", err)
	}
	fCreate(t, repo, admin, "Group", map[string]any{"name": "Readers", "roles": []any{map[string]any{"id": metadata.GeneralRoleID}}, "users": []any{map[string]any{"id": viewer.SubjectID}}})
	// Both records are readable. Only the child allows this reader to see its discussion.
	policy := records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{
		{RoleID: metadata.GeneralRoleID, Action: "read", Scope: "all"},
		{RoleID: metadata.GeneralRoleID, Action: "read_feed", Scope: "own"},
	}}
	if err := repo.publishACL(ctx, admin, "Note", policy); err != nil {
		t.Fatal(err)
	}
	total := func(want int64) {
		t.Helper()
		page, err := repo.AttachmentTree(ctx, viewer, root, records.AttachmentTreeQuery{IncludeTotal: true, Limit: 1, Offset: 10})
		if err != nil || page.Total == nil || *page.Total != want || len(page.Items) != 0 {
			t.Fatal("visible comment total", page, err)
		}
	}
	total(3)
	folder := records.AttachmentTreeItem{Kind: "comments", Field: storage.CommentField}
	for _, branch := range [][]records.AttachmentTreeHop{nil, path} {
		page, err := repo.AttachmentTree(ctx, viewer, root, records.AttachmentTreeQuery{Path: branch})
		if err != nil || slices.Contains(page.Items, folder) != (len(branch) != 0) {
			t.Fatalf("discussion visibility at %+v: %+v, %v", branch, page, err)
		}
	}
	if _, err := repo.AttachmentTree(ctx, viewer, root, records.AttachmentTreeQuery{Field: storage.CommentField}); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("private discussion", err)
	}
	first, err := repo.AttachmentTree(ctx, viewer, root, query)
	if err != nil || !reflect.DeepEqual(first.Items, []records.AttachmentTreeItem{b, a}) || first.NextOffset == nil || *first.NextOffset != 2 {
		t.Fatal("reply files in attachment order", first, err)
	}
	query.Offset = *first.NextOffset
	last, err := repo.AttachmentTree(ctx, viewer, root, query)
	if err != nil || !reflect.DeepEqual(last.Items, []records.AttachmentTreeItem{original}) || last.NextOffset != nil {
		t.Fatal("original comment only", last, err)
	}
	policy.Grants = policy.Grants[:1]
	if err := repo.publishACL(ctx, admin, "Note", policy); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.AttachmentTree(ctx, viewer, root, query); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("revoked discussion access on a saved path", err)
	}
	total(0)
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
	db := &Service{sessionPool: pool}
	if _, err := db.OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	_, store, _ := mirroredUploadStore(t, db, t.TempDir())
	service := storage.Attachments{Files: store, Claims: repo}
	for _, hop := range path[3:5] {
		ref := records.Ref{Object: hop.Object, ID: hop.ID}
		file, err := service.Stage(ctx, p, storage.Target{Object: ref.Object, RecordID: ref.ID, Field: storage.CommentField, Name: "test.txt"}, bytes.NewBufferString("file"))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := repo.PostComment(ctx, p, ref, records.CommentInput{ID: records.NewID(), Attachments: []string{file.ID}}); err != nil {
			t.Fatal(err)
		}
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
	count := func() int64 {
		t.Helper()
		out := page(records.AttachmentTreeQuery{IncludeTotal: true})
		if out.Total == nil || *out.Total != 1 {
			t.Fatalf("only the fourth-level file should count: %+v", out)
		}
		return int64(tr.n.Load())
	}
	// More siblings at the same depth must not cause per-record queries.
	count()
	baseline := count()
	for range 11 {
		child(top.ID)
	}
	if cost := count(); cost > baseline {
		t.Fatalf("total with one child took %d queries, with twelve took %d", baseline, cost)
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
	if !reflect.DeepEqual(leaf.Items, []records.AttachmentTreeItem{
		{Field: "docs", Kind: "attachments"}, {Field: storage.CommentField, Kind: "comments"},
	}) {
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

func TestAttachmentTreeTaskOnlyShowsOwnFiles(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	if _, err := db.OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	_, files, _ := mirroredUploadStore(t, db, t.TempDir())
	service := storage.Attachments{Files: files, Claims: repo}
	create := func(name string, parent *records.Ref) records.Ref {
		t.Helper()
		values := map[string]any{"name": name}
		if parent != nil {
			values["parentTaskId"] = parent.ID
		}
		task := records.Ref{Object: "Task", ID: fCreate(t, repo, p, "Task", values).ID}
		target := storage.Target{Object: task.Object, RecordID: task.ID, Field: storage.CommentField, Name: name + ".txt"}
		file, err := service.Stage(ctx, p, target, bytes.NewBufferString(name))
		if err != nil {
			t.Fatal(err)
		}
		in := records.CommentInput{ID: records.NewID(), Attachments: []string{file.ID}}
		if _, err := repo.PostComment(ctx, p, task, in); err != nil {
			t.Fatal(err)
		}
		return task
	}
	parent := create("parent", nil)
	child := create("child", &parent)
	for _, task := range []records.Ref{parent, child} {
		page, err := repo.AttachmentTree(ctx, p, task, records.AttachmentTreeQuery{IncludeTotal: true})
		want := []records.AttachmentTreeItem{{Kind: "attachments", Field: "description"}, {Kind: "comments", Field: storage.CommentField}}
		if err != nil || page.MaxDepth != 0 || page.Total == nil || *page.Total != 1 || !reflect.DeepEqual(page.Items, want) {
			t.Fatal("only the task's own description and comments", page, err)
		}
	}
	path := []records.AttachmentTreeHop{{Object: child.Object, ID: child.ID, Field: "subtasks"}}
	if _, err := repo.AttachmentTree(ctx, p, parent, records.AttachmentTreeQuery{Path: path}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("must not follow a task edge", err)
	}
}
