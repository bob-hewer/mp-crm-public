package postgres

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

// A draft has an identity before it has a row. A failed graph must never leave
// an apparently valid root, and a trashed record must keep its identity.
func TestDraftGraphAndRecordLifecycle(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"},"next":{"type":"relation"}},"relations":{"next":{"targets":["Note"]}}}`)}})
	id := records.NewID()
	_, err := repo.Get(ctx, p, "Note", id)
	if !errors.Is(err, records.ErrNotFound) {
		t.Fatal("draft unexpectedly persisted", err)
	}
	child := records.NewID()
	cmd := records.Change{ID: id, Values: map[string]any{"name": "root", "nextId": child}, Related: []records.Node{{Object: "Note", ID: child, Values: map[string]any{"name": "child", "nextId": records.NewID()}}}}
	if _, err = repo.Create(ctx, p, "Note", cmd); err == nil {
		t.Fatal("missing third-level target accepted")
	}
	var n int
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_data.record_identity WHERE object_key='Note'`).Scan(&n); err != nil || n != 0 {
		t.Fatal(n, err)
	}
	delete(cmd.Related[0].Values, "nextId")
	row, err := repo.Create(ctx, p, "Note", cmd)
	if err != nil || row.ID != id || row.Values["nextName"] != "child" || row.Version != 1 {
		t.Fatal(row, err)
	}
	row, err = repo.Update(ctx, p, "Note", id, records.Change{Version: row.Version, Values: map[string]any{"name": "revised"}})
	if err != nil || row.Version != 2 {
		t.Fatal(row, err)
	}
	if err = repo.Delete(ctx, p, "Note", id, 1); !errors.Is(err, records.ErrConflict) {
		t.Fatal("stale delete", err)
	}
	if err = repo.Delete(ctx, p, "Note", id, 2); err != nil {
		t.Fatal(err)
	}
	if _, err = repo.Get(ctx, p, "Note", id); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	if _, err = repo.Create(ctx, p, "Note", records.Change{ID: id, Values: map[string]any{"name": "resurrect"}}); !errors.Is(err, records.ErrConflict) {
		t.Fatal(err)
	}
}

func recordFixture(t *testing.T, files fstest.MapFS) (*RecordRepository, *pgxpool.Pool, iam.Principal) {
	t.Helper()
	c, err := metadata.Load(resources.Factory(), files)
	if err != nil {
		t.Fatal(err)
	}
	return recordFixtureWithCatalog(t, c)
}

func recordFixtureWithCatalog(t *testing.T, c *metadata.Catalog) (*RecordRepository, *pgxpool.Pool, iam.Principal) {
	t.Helper()
	ctx := t.Context()
	pool := testmetadata.Database(t)
	db := &Service{sessionPool: pool}
	if err := db.PublishCatalog(ctx, c, true); err != nil {
		t.Fatal(err)
	}
	accounts := db.Accounts()
	if err := iam.NewRegistration(accounts).Register(ctx, "recordadmin", "records account password!", nil); err != nil {
		t.Fatal(err)
	}
	user, _, err := accounts.Credential(ctx, "recordadmin")
	if err != nil {
		t.Fatal(err)
	}
	p := iam.Principal{SubjectID: user}
	read := func() *metadata.Catalog { return c }
	repo := db.Records(read).WithRolePublication(fixtureRoleAcceptance(db, read))
	return repo, pool, p
}

// These SQL-only fixtures install each case's chosen grants explicitly. Drive
// the real acknowledgment transaction, keeping per-role policy choices with
// the fixture. The app integration suite exercises the filesystem publisher.
func fixtureRoleAcceptance(db *Service, snapshot func() *metadata.Catalog) func(context.Context) error {
	return func(ctx context.Context) error {
		pending, err := db.PendingRoleKeys(ctx)
		if err != nil || len(pending) == 0 {
			return err
		}
		c := snapshot()
		return db.PublishCatalogExpected(ctx, c.WithInitializedRoles(pending, true), false, c.Digest())
	}
}

func TestInverseRequiredMembershipAndAtomicConstraints(t *testing.T) {
	repo, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{"fields":{"entries":{"type":"relation_many"}},"relations":{"entries":{"targets":["Entry"],"inverseOf":"folder"}}}`)},
		"definition/objects/Entry.json":  {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"name","unique":true}]}},"fields":{"name":{"type":"short_text"},"folder":{"type":"relation","settings":{"required":true}}},"relations":{"folder":{"targets":["Folder"]}}}`)},
	})
	ctx := t.Context()
	parent, one, two := records.NewID(), records.NewID(), records.NewID()
	cmd := records.Change{ID: parent, Values: map[string]any{"name": "Folder", "entries": []any{map[string]any{"id": one}, map[string]any{"id": two}}}, Related: []records.Node{
		{Object: "Entry", ID: one, Values: map[string]any{"name": "duplicate"}},
		{Object: "Entry", ID: two, Values: map[string]any{"name": "duplicate"}},
	}}
	if _, err := repo.Create(ctx, p, "Folder", cmd); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
	var count int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_data.record_identity WHERE object_key IN ('Folder','Entry')`).Scan(&count); err != nil || count != 0 {
		t.Fatal(count, err)
	}
	cmd.Related[1].Values["name"] = "unique"
	row, err := repo.Create(ctx, p, "Folder", cmd)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{one, two} {
		child, err := repo.Get(ctx, p, "Entry", id)
		if err != nil || child.Values["folderId"] != parent || child.Values["folderName"] != "Folder" {
			t.Fatal(child, err)
		}
	}
	if err := repo.Delete(ctx, p, "Folder", parent, row.Version); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("deleted target of a live required field", err)
	}
	if err := repo.Delete(ctx, p, "Entry", one, 1); err != nil {
		t.Fatal(err)
	}
	updated, err := repo.Get(ctx, p, "Folder", parent)
	if err != nil || updated.Version != 2 || len(updated.Values["entries"].([]any)) != 1 {
		t.Fatal(updated, err)
	}
	entries, err := repo.List(ctx, p, "Entry", records.ListOptions{Limit: 10})
	if err != nil || len(entries) != 1 || entries[0].ID != two {
		t.Fatal(entries, err)
	}
}

func TestGraphInsertsCycleOfRequiredReferencesAcrossTables(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/LeftSide.json":  {Data: []byte(`{"fields":{"right":{"type":"relation","settings":{"required":true}}},"relations":{"right":{"targets":["RightSide"]}}}`)},
		"definition/objects/RightSide.json": {Data: []byte(`{"fields":{"left":{"type":"relation","settings":{"required":true}}},"relations":{"left":{"targets":["LeftSide"]}}}`)},
	})
	ctx := t.Context()
	left, right := records.NewID(), records.NewID()
	row, err := repo.Create(ctx, p, "LeftSide", records.Change{ID: left, Values: map[string]any{"name": "L", "rightId": right}, Related: []records.Node{{Object: "RightSide", ID: right, Values: map[string]any{"name": "R", "leftId": left}}}})
	if err != nil || row.Values["rightName"] != "R" {
		t.Fatal(row, err)
	}
	other, err := repo.Get(ctx, p, "RightSide", right)
	if err != nil || other.Values["leftName"] != "L" {
		t.Fatal(other, err)
	}
}

func TestChangeLinkKeepsOtherMembersAndVersionOnNoOp(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Box.json": {Data: []byte(`{"fields":{"links":{"type":"relation_many"},"first":{"type":"relation"}},"relations":{"links":{"targets":["Box"]},"first":{"targets":["Box"]}}}`)}})
	makeBox := func(title string) records.Row {
		t.Helper()
		row, err := repo.Create(t.Context(), p, "Box", records.Change{Values: map[string]any{"name": title}})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	ctx := t.Context()
	a, b, c := makeBox("A"), makeBox("B"), makeBox("C")
	change := func(field, id string, add bool, want int64) {
		t.Helper()
		row, err := repo.ChangeLink(ctx, p, "Box", a.ID, field, records.Ref{Object: "Box", ID: id}, add, a.Version)
		if err != nil || row.Version != want {
			t.Fatal(row, err)
		}
		a = row
	}
	change("links", b.ID, true, 2)
	change("links", b.ID, true, 2)
	change("links", c.ID, true, 3)
	change("links", b.ID, false, 4)
	if len(a.Values["links"].([]any)) != 1 || a.Values["links"].([]any)[0].(map[string]any)["id"] != c.ID {
		t.Fatal(a)
	}
	change("first", b.ID, true, 5)
	change("first", c.ID, false, 5)
	change("first", c.ID, true, 6)
	change("first", c.ID, false, 7)
	if a.Values["firstId"] != nil {
		t.Fatal(a)
	}
	if _, err := repo.ChangeLink(ctx, p, "Box", a.ID, "links", records.Ref{Object: "User", ID: b.ID}, true, a.Version); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
	if _, err := repo.ChangeLink(ctx, p, "Box", a.ID, "createdBy", records.Ref{Object: "User", ID: p.SubjectID}, false, a.Version); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := repo.ChangeLink(ctx, p, "Box", a.ID, "links", records.Ref{Object: "Box", ID: b.ID}, true, 1); !errors.Is(err, records.ErrConflict) {
		t.Fatal(err)
	}
}

type countRecordQueries struct{ n atomic.Int64 }

func (c *countRecordQueries) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	c.n.Add(1)
	return ctx
}
func (*countRecordQueries) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func TestListLoadsMembershipsForWholePage(t *testing.T) {
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"links":{"type":"relation_many"}},"relations":{"links":{"targets":["Note"]}}}`)}})
	ctx := t.Context()
	makeRow := func(name string, links ...string) records.Row {
		t.Helper()
		refs := []any{}
		for _, id := range links {
			refs = append(refs, map[string]any{"id": id})
		}
		row, err := repo.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": name, "links": refs}})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	a := makeRow("a")
	b := makeRow("b", a.ID)
	c := makeRow("c", a.ID, b.ID)
	cfg := pool.Config()
	counter := new(countRecordQueries)
	cfg.ConnConfig.Tracer = counter
	readPool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer readPool.Close()
	reader := (&Service{sessionPool: readPool}).Records(repo.snapshot)
	size := func(limit int) ([]records.Row, int64) {
		t.Helper()
		counter.n.Store(0)
		page, err := reader.List(ctx, p, "Note", records.ListOptions{Limit: limit})
		if err != nil {
			t.Fatal(err)
		}
		return page, counter.n.Load()
	}
	size(1)
	_, one := size(1)
	page, three := size(3)
	if three > one+1 {
		t.Errorf("list did per-record database round trips: one=%d three=%d", one, three)
	}
	if len(page) != 3 {
		t.Fatal(len(page))
	}
	middle, err := reader.List(ctx, p, "Note", records.ListOptions{Limit: 1, Offset: 1})
	if err != nil || len(middle) != 1 || middle[0].ID != page[1].ID || page[0].ID >= page[1].ID || page[1].ID >= page[2].ID {
		t.Fatalf("unexpected page order or offset: full=%v middle=%v err=%v", page, middle, err)
	}
	end, err := reader.List(ctx, p, "Note", records.ListOptions{Limit: 1, Offset: 3})
	if err != nil || len(end) != 0 {
		t.Fatalf("expected empty final page, got %v, %v", end, err)
	}
	expected := map[string]map[string]bool{a.ID: {}, b.ID: {"a": true}, c.ID: {"a": true, "b": true}}
	for _, r := range page {
		got := r.Values["links"].([]any)
		names, ok := expected[r.ID]
		if !ok || len(names) != len(got) {
			t.Fatal(r)
		}
		for _, v := range got {
			if !names[v.(map[string]any)["name"].(string)] {
				t.Fatal(r)
			}
		}
	}
}

func TestGraphUpdateReleasesUniqueValueForNewRelatedRow(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"code","unique":true}]}},"fields":{"code":{"type":"short_text"},"next":{"type":"relation"}},"relations":{"next":{"targets":["Batch"]}}}`)}})
	ctx := t.Context()
	root, err := repo.Create(ctx, p, "Batch", records.Change{Values: map[string]any{"name": "old", "code": "A"}})
	if err != nil {
		t.Fatal(err)
	}
	id := records.NewID()
	row, err := repo.Update(ctx, p, "Batch", root.ID, records.Change{Version: root.Version, Values: map[string]any{"code": "B", "nextId": id}, Related: []records.Node{{Object: "Batch", ID: id, Values: map[string]any{"name": "new", "code": "A"}}}})
	if err != nil || row.Values["code"] != "B" || row.Values["nextName"] != "new" {
		t.Fatal(row, err)
	}
	linked, err := repo.Get(ctx, p, "Batch", id)
	if err != nil || linked.Values["code"] != "A" {
		t.Fatal(linked, err)
	}
}

func TestGraphBatchesRelationTargetReadsAndEdgeWrites(t *testing.T) {
	repo, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{"fields":{"links":{"type":"relation_many"}},"relations":{"links":{"targets":["Note"]}}}`)},
	})
	ctx := t.Context()
	links := make([]any, 100)
	for i := range links {
		target, err := repo.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": "target"}})
		if err != nil {
			t.Fatal(err)
		}
		links[i] = map[string]any{"id": target.ID}
	}
	cfg := pool.Config()
	counter := new(countRecordQueries)
	cfg.ConnConfig.Tracer = counter
	tracePool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer tracePool.Close()
	writer := (&Service{sessionPool: tracePool}).Records(repo.snapshot)
	save := func(count int) int64 {
		t.Helper()
		counter.n.Store(0)
		row, err := writer.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": "source", "links": links[:count]}})
		if err != nil {
			t.Fatal(err)
		}
		if len(row.Values["links"].([]any)) != count {
			t.Fatalf("saved links = %v, want %d members", row.Values["links"], count)
		}
		return counter.n.Load()
	}
	one, hundred := save(1), save(100)
	t.Logf("SQL queries for 1 link: %d; for 100 links: %d", one, hundred)
	if hundred > one+4 {
		t.Errorf("query count grows with link count")
	}
	incremental := func(count int) int64 {
		t.Helper()
		root, err := repo.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": "source for incremental edits"}})
		if err != nil {
			t.Fatal(err)
		}
		graph, err := records.NewGraph(repo.snapshot(), "Note", root)
		if err != nil {
			t.Fatal(err)
		}
		for _, raw := range links[:count] {
			ref := records.Ref{Object: "Note", ID: raw.(map[string]any)["id"].(string)}
			if err := graph.EditMembership(graph.Root().Ref(), "links", ref, true); err != nil {
				t.Fatal(err)
			}
		}
		counter.n.Store(0)
		if err := graph.Save(ctx, p, writer); err != nil {
			t.Fatal(err)
		}
		calls := counter.n.Load()
		if got, err := graph.Links(graph.Root().Ref(), "links"); err != nil || len(got) != count {
			t.Fatalf("incremental links = %v, %v, want %d members", got, err, count)
		}
		return calls
	}
	one, hundred = incremental(1), incremental(100)
	t.Logf("SQL queries for 1 incremental edit: %d; for 100 edits: %d", one, hundred)
	if hundred > one+4 {
		t.Errorf("query count grows with incremental link edits")
	}

}
