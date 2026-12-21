package postgres

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestRecordQuery(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"rank":{"type":"integer"}}}`)}})
	query, ok := any(repo).(records.QueryRepository)
	if !ok {
		t.Fatal("missing record query implementation")
	}
	ctx := t.Context()
	for i, name := range []string{"Alpha%", "Beta", "Alpha%", "delta", "omega"} {
		values := map[string]any{"name": name}
		if i < 3 {
			values["rank"] = int64(i%2 + 1)
		}
		if _, err := repo.Create(ctx, p, "Note", records.Change{Values: values}); err != nil {
			t.Fatal(err)
		}
	}
	q := records.Query{Fields: []string{"name"}, Sort: []records.QuerySort{{Field: "rank", Desc: true}, {Field: "name"}}, IncludeTotal: true, Limit: 1}
	seen := map[string]bool{}
	for i, name := range []string{"Beta", "Alpha%", "Alpha%", "delta", "omega"} {
		page, err := query.Query(ctx, p, "Note", q)
		if err != nil || len(page.Items) != 1 || page.Total == nil || *page.Total != 5 {
			t.Fatalf("page %d: %+v %v", i, page, err)
		}
		row := page.Items[0]
		if seen[row.ID] || len(row.Values) != 1 || row.Values["name"] != name || (i == 4) != (page.NextCursor == "") {
			t.Fatal(page)
		}
		seen[row.ID] = true
		q.Cursor = page.NextCursor
		if i == 0 {
			other := q
			other.Search = "Beta"
			if _, err := query.Query(ctx, p, "Note", other); !errors.Is(err, records.ErrInvalid) {
				t.Fatal(err)
			}
		}
	}
	page, err := query.Query(ctx, p, "Note", records.Query{Search: "a%", CountOnly: true})
	if err != nil || page.Total == nil || *page.Total != 2 || len(page.Items) != 0 {
		t.Fatal(page, err)
	}
	s, err := query.Search(ctx, p, records.Search{Search: "ALPHA%", Limit: 1})
	if err != nil || len(s.Items) != 1 || s.Items[0].Object != "Note" || len(s.Items[0].Row.Values) != 1 {
		t.Fatal(s, err)
	}
	list := fCreate(t, repo, p, "TaskList", map[string]any{"name": "Private sprint"})
	page, err = query.Query(ctx, p, "TaskList", records.Query{Search: "Private sprint"})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != list.ID {
		t.Fatal("the tasks workspace must still find its lists", err)
	}
	s, err = query.Search(ctx, p, records.Search{Search: "Private sprint"})
	if err != nil || len(s.Items) != 0 {
		t.Fatal("global search must skip service objects", err)
	}
}

func TestTagSearch(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Proposal.json": {Data: []byte(`{}`)},
		"definition/objects/Request.json":  {Data: []byte(`{}`)},
	})
	reader := discussionMember(t, repo, admin, "tag.reader")
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"key": "read_tags", "name": "Tag reader", "users": []any{map[string]any{"id": reader.SubjectID}},
	})
	allowRead := func(name metadata.AccessLevel) {
		t.Helper()
		if err := repo.publishACL(ctx, admin, "Proposal", records.ObjectACL{
			OwnerField: "createdBy", Grants: []records.RoleGrant{
				{RoleID: role.ID, Action: "create", Scope: "all"},
				{RoleID: role.ID, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{
					"tags": metadata.AccessOwn, "name": name,
				}},
			},
		}); err != nil {
			t.Fatal(err)
		}
	}
	allowRead(metadata.AccessAll)
	if _, err := repo.SaveTagCatalog(ctx, admin, records.TagCatalog{Items: []records.TagOption{
		{Key: "client", Label: "Customer", Active: true}, {Key: "client_new", Label: "New", Active: true},
	}}); err != nil {
		t.Fatal(err)
	}
	add := func(actor iam.Principal, object, name string, tags ...any) records.Row {
		t.Helper()
		return fCreate(t, repo, actor, object, map[string]any{"name": name, "tags": tags})
	}
	own := add(reader, "Proposal", "Own", "client_new", "client")
	allowRead(metadata.AccessNone)
	add(admin, "Proposal", "Other", "client")
	add(admin, "Proposal", "client", "client_new")
	add(admin, "Request", "Another object", "client")
	removed := add(admin, "Request", "Deleted", "client")
	if err := repo.Delete(ctx, admin, "Request", removed.ID, removed.Version); err != nil {
		t.Fatal(err)
	}
	q := records.Search{Tag: "client", Limit: 1}
	for i, object := range []string{"Proposal", "Proposal", "Request"} {
		page, err := repo.Search(ctx, admin, q)
		if err != nil || len(page.Items) != 1 || page.Items[0].Object != object ||
			len(page.Items[0].Row.Values) != 1 || page.Items[0].Row.Values["name"] == "client" ||
			(page.NextCursor == "") != (i == 2) {
			t.Fatal("tag page", i, page, err)
		}
		if i == 0 {
			for _, invalid := range []records.Search{
				{Tag: "client_new", Cursor: page.NextCursor}, {Tag: "client", Cursor: "bad"},
				{Search: "client", Cursor: page.NextCursor}, {Search: "client", Tag: "client"},
			} {
				if _, err := repo.Search(ctx, admin, invalid); !errors.Is(err, records.ErrInvalid) {
					t.Fatal("accepted invalid search", invalid, err)
				}
			}
			if _, err := repo.Search(ctx, reader, records.Search{Tag: q.Tag, Cursor: page.NextCursor}); !errors.Is(err, records.ErrInvalid) {
				t.Fatal("accepted a different user's cursor", err)
			}
		}
		q.Cursor = page.NextCursor
	}
	page, err := repo.Search(ctx, reader, q)
	if err != nil || len(page.Items) != 1 || page.Items[0].Row.ID != own.ID ||
		len(page.Items[0].Row.Values) != 0 || page.NextCursor != "" {
		t.Fatal("tag and title permissions are independent", page, err)
	}

	if err := repo.publishACL(ctx, admin, "Task", records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all"},
	}}); err != nil {
		t.Fatal(err)
	}
	list := fCreate(t, repo, admin, "TaskList", map[string]any{"name": "Private", "private": true})
	fCreate(t, repo, admin, "Task", map[string]any{"name": "Private task", "listId": list.ID, "tags": []any{"client"}})
	visible := add(admin, "Task", "Visible task", "client")
	q.Limit = 200
	page, err = repo.Search(ctx, reader, q)
	if err != nil || len(page.Items) != 2 || page.Items[1].Object != "Task" || page.Items[1].Row.ID != visible.ID {
		t.Fatal("tag search must respect private task lists", page, err)
	}
	var matches []records.SearchItem
	snapshot := records.Search{Tag: q.Tag, Group: "snapshot", IncludeAvatar: new(bool)}
	err = repo.SearchSnapshot(ctx, reader, snapshot, func(item records.SearchItem) error {
		matches = append(matches, item)
		return nil
	})
	if err != nil || len(matches) != 2 || matches[0].Row.ID != own.ID || matches[0].Row.Values["name"] != nil ||
		matches[1].Row.ID != visible.ID {
		t.Fatal("snapshot must respect tag, title and private list permissions", matches, err)
	}
	// Independently paged groups apply the same grants.
	table := records.Search{Tag: q.Tag, Group: "records", Object: "Proposal", Limit: 1}
	page, err = repo.Search(ctx, reader, table)
	if err != nil || page.Totals == nil || *page.Totals != (records.SearchTotals{Records: 1, Tasks: 1}) ||
		len(page.Items) != 1 || page.Items[0].Row.ID != own.ID || page.Items[0].Row.Values["name"] != nil {
		t.Fatal("grouped tag search must apply tag and title grants before counting and projection", page, err)
	}
	table.Group, table.Object = "tasks", ""
	page, err = repo.Search(ctx, reader, table)
	if err != nil || page.Totals == nil || page.Totals.Tasks != 1 || len(page.Items) != 1 || page.Items[0].Row.ID != visible.ID {
		t.Fatal("private list leaked into tagged tasks", page, err)
	}
	repo.publishAdminPolicy(t, "tasks", `{"read_tags":{"read":null}}`)
	page, err = repo.Search(ctx, reader, table)
	if err != nil || page.Totals == nil || page.Totals.Tasks != 0 || len(page.Items) != 0 {
		t.Fatal("revoked task access leaked into the tag page", page, err)
	}
	page, err = repo.Search(ctx, reader, q)
	if err != nil || len(page.Items) != 1 || page.Items[0].Row.ID != own.ID {
		t.Fatal("tag search must respect module access", page, err)
	}
}

func TestQueryPageScratchIsolation(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"rank":{"type":"integer"},"labels":{"type":"multi_enum","settings":{"options":["a","b"]}}}}`)}})
	ctx := t.Context()
	for _, v := range []map[string]any{{"name": "A", "rank": 1, "labels": []any{"a"}}, {"name": "B"}, {"name": "C", "rank": 3, "labels": []any{"b"}}} {
		if _, err := repo.Create(ctx, p, "Note", records.Change{Values: v}); err != nil {
			t.Fatal(err)
		}
	}
	page, err := repo.Query(ctx, p, "Note", records.Query{Fields: []string{"name", "rank", "labels"}, Sort: []records.QuerySort{{Field: "name"}}})
	if err != nil || len(page.Items) != 3 {
		t.Fatal(page, err)
	}
	for i, want := range []string{`{"labels":["a"],"name":"A","rank":1}`, `{"labels":[],"name":"B","rank":null}`, `{"labels":["b"],"name":"C","rank":3}`} {
		got, err := json.Marshal(page.Items[i].Values)
		if err != nil || string(got) != want {
			t.Errorf("row %d: %s %v", i, got, err)
		}
	}
}

func TestRecordQueryBoundaries(t *testing.T) {
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"rank":{"type":"integer"},"body":{"type":"long_text"}}}`)}})
	ctx := t.Context()
	for _, q := range []records.Query{
		{Limit: 201}, {Limit: 1001}, {Fields: []string{"name", "name"}}, {Fields: []string{"bad"}},
		{Sort: []records.QuerySort{{Field: "name"}, {Field: "name"}}}, {Cursor: "bad"}, {Search: " "},
	} {
		if _, err := repo.Query(ctx, p, "Note", q); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("%+v => %v", q, err)
		}
	}
	for i := range 2 {
		row, err := repo.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": "n", "rank": records.MaxSafeInteger - int64(i)}})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = pool.Exec(ctx, "UPDATE "+objectTable("Note")+" SET "+attr("body")+"=repeat('x',$1) WHERE id=$2", queryPageBytes/2, row.ID); err != nil {
			t.Fatal(err)
		}
	}
	q := records.Query{Limit: 2, Fields: []string{"body", "rank"}, Sort: []records.QuerySort{{Field: "rank", Desc: true}}}
	first, err := repo.Query(ctx, p, "Note", q)
	if err != nil || len(first.Items) != 1 || first.NextCursor == "" || first.Items[0].Values["rank"] != int64(records.MaxSafeInteger) {
		t.Fatalf("byte bound first: %v, %d", err, len(first.Items))
	}
	q.Cursor = first.NextCursor
	last, err := repo.Query(ctx, p, "Note", q)
	if err != nil || len(last.Items) != 1 || last.NextCursor != "" || last.Items[0].ID == first.Items[0].ID {
		t.Fatalf("byte bound last: %v, %d", err, len(last.Items))
	}
	if _, err = pool.Exec(ctx, "UPDATE "+objectTable("Note")+" SET "+attr("body")+"=repeat('x',$1)", queryPageBytes); err != nil {
		t.Fatal(err)
	}
	if _, err = repo.Query(ctx, p, "Note", q); !errors.Is(err, records.ErrQueryTooLarge) {
		t.Fatal(err)
	}
	q = records.Query{Fields: []string{"rank"}}
	if page, err := repo.Query(ctx, p, "Note", q); err != nil || len(page.Items) != 2 {
		t.Fatal(err)
	}
}

func TestCursorRejectsChangedPosition(t *testing.T) {
	order := queryOrder{terms: []queryTerm{{cast: "bigint"}}}
	value := "42"
	token, err := order.encode(queryPosition{ID: records.NewID(), Values: []*string{&value}})
	if err != nil {
		t.Fatal(err)
	}
	b, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		t.Fatal(err)
	}
	changed := bytes.Replace(b, []byte(`"42"`), []byte(`"invalid"`), 1)
	if _, err := order.decode(base64.RawURLEncoding.EncodeToString(changed)); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("corrupt cursor accepted", err)
	}
}

// Hold a real read behind an exclusive lock so cancellation is exercised
// while pgx is waiting for the server, before any page can be materialized.
func TestRecordQueryCancellation(t *testing.T) {
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"rank":{"type":"integer"}}}`)}})
	ctx, stop := context.WithTimeout(t.Context(), 10*time.Second)
	defer stop()
	blocker, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer blocker.Rollback(t.Context())
	table := objectTable("Note")
	if _, err = blocker.Exec(ctx, "LOCK TABLE "+table+" IN ACCESS EXCLUSIVE MODE"); err != nil {
		t.Fatal(err)
	}
	request, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := repo.Query(request, p, "Note", records.Query{IncludeTotal: true})
		done <- err
	}()
	for {
		var waiting bool
		if err := blocker.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND relation=$1::text::regclass AND NOT granted)`, table).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("read returned before waiting for lock: %v", err)
		case <-time.After(10 * time.Millisecond):
		}
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled query: %v", err)
		}
	case <-ctx.Done():
		t.Fatal("read remained blocked after cancellation")
	}
	for pool.Stat().AcquiredConns() != 1 {
		select {
		case <-ctx.Done():
			t.Fatal("query connection still checked out")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func BenchmarkQueryRowBudget(b *testing.B) {
	row := records.Row{ID: records.NewID(), Version: 1, Values: map[string]any{"name": "<Deal> & \n"}}
	for i := range 300 {
		row.Values[fmt.Sprintf("n%d", i)] = i
	}
	expected, err := json.Marshal(row)
	if err != nil {
		b.Fatal(err)
	}
	b.Run("marshal", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			data, err := json.Marshal(row)
			if err != nil || len(data) != len(expected) {
				b.Fatal(err)
			}
		}
	})
	b.Run("count", func(b *testing.B) {
		var n rowSize
		enc := json.NewEncoder(&n)
		b.ReportAllocs()
		for b.Loop() {
			n = 0
			if err := enc.Encode(row); err != nil || int(n)-1 != len(expected) {
				b.Fatalf("size %d, want %d: %v", n-1, len(expected), err)
			}
		}
	})
}

func TestRootRecordLimits(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Container.json": {Data: []byte(`{}`)},
		"definition/objects/Entry.json":     {Data: []byte(`{"fields":{"container":{"type":"relation"}},"relations":{"container":{"targets":["Container"]}}}`)},
	})
	ctx := t.Context()
	parent := fCreate(t, repo, p, "Container", map[string]any{"name": "Box"})
	var ids []string
	for range 201 {
		row := fCreate(t, repo, p, "Entry", map[string]any{"name": "Example entry", "containerId": parent.ID})
		ids = append(ids, row.ID)
	}
	q := records.Query{IncludeTotal: true}
	first, err := repo.Query(ctx, p, "Entry", q)
	if err != nil || len(first.Items) != 50 || first.Total == nil || *first.Total != 201 || first.NextCursor == "" {
		t.Fatalf("default page: %d %v", len(first.Items), err)
	}
	q.Limit = 200
	full, err := repo.Query(ctx, p, "Entry", q)
	if err != nil || len(full.Items) != 200 || full.Total == nil || *full.Total != 201 || full.NextCursor == "" {
		t.Fatalf("full page: %d %v", len(full.Items), err)
	}
	q.Cursor = full.NextCursor
	last, err := repo.Query(ctx, p, "Entry", q)
	if err != nil || len(last.Items) != 1 || last.NextCursor != "" || last.Total == nil || *last.Total != 201 {
		t.Fatalf("final page: %d %v", len(last.Items), err)
	}
	seen := map[string]bool{}
	for _, row := range append(full.Items, last.Items...) {
		if seen[row.ID] || row.Values["containerId"] != parent.ID || row.Values["containerName"] != "Box" {
			t.Fatalf("invalid page or missing link: %+v", row)
		}
		seen[row.ID] = true
	}
	if page, err := repo.Search(ctx, p, records.Search{Search: "Example entry"}); err != nil || len(page.Items) != 50 {
		t.Errorf("default search size: %d %v", len(page.Items), err)
	}
	// The first object ends mid-page. Jump across it and then restrict the
	// table to one object without counting or skipping its neighbours.
	fCreate(t, repo, p, "Container", map[string]any{"name": "Example entry"})
	fCreate(t, repo, p, "Task", map[string]any{"name": "Example entry"})
	for _, object := range []string{"", "Entry"} {
		want := 202
		if object != "" {
			want = 201
		}
		found := map[string]bool{}
		for start := 0; start < want; start += 50 {
			page, err := repo.Search(ctx, p, records.Search{Group: "records", Object: object, Search: "Example entry", Offset: start, Limit: 50})
			if err != nil || page.Totals == nil || page.Totals.Records != int64(want) || page.Totals.Tasks != 1 || len(page.Items) != min(50, want-start) {
				t.Fatalf("search %q at %d: %+v %d %v", object, start, page.Totals, len(page.Items), err)
			}
			for _, hit := range page.Items {
				if found[hit.Row.ID] || hit.Object == "Task" || object != "" && hit.Object != object || hit.Row.Values["updatedAt"] == nil {
					t.Fatalf("duplicate, wrong object or missing date at %d: %+v", start, hit)
				}
				found[hit.Row.ID] = true
			}
		}
		for _, id := range ids {
			if !found[id] {
				t.Fatal("missing search result", id)
			}
		}
	}
	for _, n := range []int{200, 201} {
		check := func(name string, size int, err error) {
			t.Helper()
			if n == 200 && (size != 200 || err != nil) || n == 201 && !errors.Is(err, records.ErrInvalid) {
				t.Errorf("%s(%d) returned %d and %v", name, n, size, err)
			}
		}
		rows, err := repo.List(ctx, p, "Entry", records.ListOptions{Limit: n})
		check("list", len(rows), err)
		rows, err = repo.GetMany(ctx, p, "Entry", ids[:n])
		check("explicit IDs", len(rows), err)
		hits, err := repo.Search(ctx, p, records.Search{Search: "Example entry", Limit: n})
		check("search", len(hits.Items), err)
		actions, err := repo.Capabilities(ctx, p, "Entry", ids[:n], false)
		check("capabilities", len(actions.Items), err)
	}
}
