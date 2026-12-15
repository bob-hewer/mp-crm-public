package postgres

import (
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestLivePageProjection(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Order.json": {Data: []byte(`{
			"fields":{"owner":{"type":"relation"},"buyer":{"type":"relation"},"hidden":{"type":"short_text","settings":{"hidden":true}}},
			"relations":{"owner":{"targets":["User"]},"buyer":{"targets":["Client"]}}
		}`)},
		"definition/objects/Client.json": {Data: []byte(`{"fields":{"hidden":{"type":"short_text","settings":{"hidden":true}}}}`)},
	})
	reader := discussionMember(t, repo, admin, "reader@example.com")
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Reader", "key": "reader", "users": []any{map[string]any{"id": reader.SubjectID}}})
	read := records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all"}
	if err := repo.publishACL(ctx, admin, "Client", records.ObjectACL{Grants: []records.RoleGrant{read}}); err != nil {
		t.Fatal(err)
	}
	publish := func(grant records.RoleGrant) {
		t.Helper()
		if err := repo.publishACL(ctx, admin, "Order", records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{grant}}); err != nil {
			t.Fatal(err)
		}
	}
	publish(read)
	buyer := fCreate(t, repo, admin, "Client", map[string]any{"name": "Original"})
	order := func(name, owner string) records.Row {
		t.Helper()
		return fCreate(t, repo, admin, "Order", map[string]any{"name": name, "buyerId": buyer.ID, "ownerId": owner})
	}
	other := order("Order 1", admin.SubjectID)
	mine := order("Order 2", reader.SubjectID)
	order("Z excluded", reader.SubjectID)
	paths := []string{"buyer.name", "buyer.hidden"}
	table := records.Subscription{Object: "Order", Query: &records.Query{
		Fields: []string{"name", "buyer"}, RelatedFields: paths, Limit: 1,
		FilterText: `name startsWith "Order"`, Sort: []records.QuerySort{{Field: "name", Desc: true}},
	}}
	card := records.Subscription{Object: "Order", ID: other.ID, Query: &records.Query{Fields: []string{}, RelatedFields: paths}}
	for _, fields := range [][]string{nil, {"hidden"}} {
		s := records.Subscription{Object: "Order", Query: &records.Query{Fields: fields}}
		if got, err := repo.LiveState(ctx, reader, s, "", nil); !errors.Is(err, records.ErrInvalid) || got.Page != nil {
			t.Fatal("accepted missing or hidden projection", fields, got.Page, err)
		}
	}
	snapshot := func(p iam.Principal, s records.Subscription, want records.Row) records.LiveState {
		t.Helper()
		got, err := repo.LiveState(ctx, p, s, "", nil)
		if err != nil || got.Page == nil || len(got.Page.Items) != 1 {
			t.Fatal("expected one projected row", s.ID, got.Page, err)
		}
		row := got.Page.Items[0]
		if row.ID != want.ID || row.Version != want.Version || s.After != nil && got.Cursor <= *s.After {
			t.Fatal("unexpected identity, version or cursor", row, got.Cursor)
		}
		return got
	}
	checkBuyer := func(s records.LiveState, name string, card bool) {
		t.Helper()
		row := s.Page.Items[0]
		if len(row.RelatedValues) != 1 || row.RelatedValues["buyer.name"] != name {
			t.Fatal("stale or hidden related value", row)
		}
		if card {
			if len(row.Values) != 0 || len(row.RelationAccess) != 0 {
				t.Fatal("empty field list exposed traversal keys", row)
			}
		} else if len(row.Values) != 3 || row.Values["buyerId"] != buyer.ID || row.Values["buyerName"] != name || !row.RelationAccess["buyer"].CanOpen || s.Page.NextCursor == "" {
			t.Fatal("wrong table projection or missing next page", s.Page)
		}
	}
	first := snapshot(reader, table, mine)
	detail := snapshot(reader, card, other)
	checkBuyer(first, "Original", false)
	checkBuyer(detail, "Original", true)
	table.After, card.After = &first.Cursor, &detail.Cursor
	table.Sources, card.Sources = first.Sources, detail.Sources
	for _, s := range []records.Subscription{table, card} {
		if got, err := repo.LiveState(ctx, reader, s, "", nil); err != nil || got.Page != nil || got.Cursor != *s.After {
			t.Fatal("idle poll returned another snapshot", got, err)
		}
	}
	rename := func(object string, row records.Row, name string) records.Row {
		t.Helper()
		saved, err := repo.Update(ctx, admin, object, row.ID, records.Change{Version: row.Version, Values: map[string]any{"name": name}})
		if err != nil {
			t.Fatal(err)
		}
		return saved
	}
	// No order changed. The shared cursor still advances past a client edit.
	rename("Client", buyer, "Renamed")
	updated := snapshot(reader, table, mine)
	checkBuyer(updated, "Renamed", false)
	checkBuyer(snapshot(reader, card, other), "Renamed", true)
	// Two writes between polls move the other order into the limited page.
	table.After = &updated.Cursor
	other = rename("Order", other, "Order 3")
	other = rename("Order", other, "Order 4")
	latest := snapshot(reader, table, other)
	if latest.Page.Items[0].Values["name"] != "Order 4" {
		t.Fatal("intermediate order revision", latest.Page)
	}
	// The second page keeps its anchor when the user changes columns.
	next := *table.Query
	next.Cursor = latest.Page.NextCursor
	window := records.Subscription{Object: "Order", Query: &next}
	snapshot(reader, window, mine)
	jump := *table.Query
	jump.LiveOffset, jump.IncludeTotal = 1, true
	offsetPage := snapshot(reader, records.Subscription{Object: "Order", Query: &jump}, mine)
	if offsetPage.Page.Total == nil || *offsetPage.Page.Total != 2 {
		t.Fatal("offset changed the full filtered count", offsetPage.Page)
	}
	expanded := next
	expanded.Fields = []string{"name", "buyer", "owner"}
	window.CursorProjection, window.Query = &next, &expanded
	owner := snapshot(reader, window, mine).Page.Items[0]
	if _, leaked := owner.Values["ownerId"]; leaked || owner.RelationAccess["owner"].CanOpen || owner.Values["ownerName"] != "reader@example.com" {
		t.Fatal("new column must follow the current viewport with a label-only link", owner)
	}
	expanded.FilterText = `name startsWith "Z"`
	if _, err := repo.LiveState(ctx, reader, window, "", nil); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("a column change accepted a different filter at the old cursor", err)
	}
	// Opening the same view after publication must use the current user's
	// row scope, role visibility and permission to traverse a link.
	read.Scope = "own"
	read.AttributeAccess = map[string]metadata.AccessLevel{"buyerId": metadata.AccessNone}
	publish(read)
	table.After, card.After = nil, nil
	limited := snapshot(reader, table, mine)
	row := limited.Page.Items[0]
	if limited.Page.NextCursor != "" || len(row.Values) != 2 || row.Values["buyerName"] != "Renamed" || row.RelationAccess["buyer"].CanOpen || len(row.RelatedValues) != 0 {
		t.Fatal("retained revoked rows or buyer access", limited.Page)
	}
	if got, err := repo.LiveState(ctx, reader, card, "", nil); !errors.Is(err, records.ErrNotFound) || got.Page != nil {
		t.Fatal("retained access to restricted card", got.Page, err)
	}
	checkBuyer(snapshot(admin, table, other), "Renamed", false)
}

func TestLivePageRelationChanges(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Order.json": {Data: []byte(`{
			"fields":{"people":{"type":"relation_many"},"clients":{"type":"parent_many"},"masked":{"type":"parent_many"},"other":{"type":"relation_many"}},
			"relations":{"people":{"targets":["Contact"]},"clients":{"targets":["Contact","Order"]},"masked":{"targets":["Contact","Order"]},"other":{"targets":["Contact"]}}
		}`)},
		"definition/objects/Contact.json": {Data: []byte(`{"fields":{"price":{"type":"decimal"},"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`)},
	})
	reader := discussionMember(t, repo, admin, "links@example.com")
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Viewer", "key": "viewer", "users": []any{map[string]any{"id": reader.SubjectID}}})
	contact := func(owner string) records.Row {
		t.Helper()
		return fCreate(t, repo, admin, "Contact", map[string]any{"name": "Contact", "ownerId": owner})
	}
	member, hidden, outsider := contact(reader.SubjectID), contact(admin.SubjectID), contact(reader.SubjectID)
	parents := []any{map[string]any{"id": member.ID, "parentType": "Contact"}}
	order := fCreate(t, repo, admin, "Order", map[string]any{
		"name": "Order", "clients": parents, "masked": parents,
		"people": []any{map[string]any{"id": member.ID}, map[string]any{"id": hidden.ID}},
		"other":  []any{map[string]any{"id": member.ID}},
	})
	if err := repo.publishACL(ctx, admin, "Contact", records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "own"},
	}}); err != nil {
		t.Fatal(err)
	}
	if err := repo.publishACL(ctx, admin, "Order", records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all", AttributeAccess: map[string]metadata.AccessLevel{"maskedParentTypes": metadata.AccessNone}},
	}}); err != nil {
		t.Fatal(err)
	}
	sub := records.Subscription{Object: "Order", ID: order.ID, Query: &records.Query{Fields: []string{"people", "clients", "masked"}}}
	read := func(s records.Subscription, want ...string) records.LiveState {
		t.Helper()
		got, err := repo.LiveState(ctx, reader, s, "", nil)
		if err != nil || !slices.Equal(got.Relations, want) {
			t.Fatal("relation invalidations", got.Relations, want, err)
		}
		return got
	}
	price := func(row records.Row, value string) records.Row {
		t.Helper()
		updated, err := repo.Update(ctx, admin, "Contact", row.ID, records.Change{Version: row.Version, Values: map[string]any{"price": value}})
		if err != nil {
			t.Fatal(err)
		}
		return updated
	}
	initial := read(sub)
	sub.After, sub.Sources = &initial.Cursor, initial.Sources
	price(outsider, "5")
	price(hidden, "6")
	unchanged := read(sub)
	sub.After = &unchanged.Cursor
	member = price(member, "7")
	price(member, "8")
	updated := read(sub, "clients", "people")
	if updated.Page == nil || !reflect.DeepEqual(initial.Page, updated.Page) {
		t.Fatal("editing prices should not change the root or its labels")
	}
	table := sub
	table.ID = ""
	read(table)
	sub.After = &updated.Cursor
	if again := read(sub); again.Page != nil {
		t.Fatal("a consumed member change triggered another read")
	}
}

func TestLivePageSkipsUnrelatedCommits(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Note.json":     {Data: []byte(`{"fields":{"closed":{"type":"boolean"},"body":{"type":"long_text","settings":{"rules":{"visible":[{"field":"closed","op":"eq","value":true}]}}}}}`)},
		"definition/objects/TaskNote.json": {Data: []byte(`{"fields":{}}`)},
	})
	first := fCreate(t, repo, p, "Note", map[string]any{"name": "First", "body": "before"})
	reader, tr := costReader(t, repo, pool)
	s := records.Subscription{Object: "Note", ID: first.ID, Query: &records.Query{Fields: []string{"body"}}}
	poll := func(want string) {
		t.Helper()
		tr.hydrated = 0
		got, err := reader.LiveState(ctx, p, s, "", nil)
		if err != nil || s.After != nil && got.Cursor <= *s.After {
			t.Fatal("journal cursor", got, err)
		}
		if want == "" {
			if got.Page != nil || tr.hydrated != 0 {
				t.Fatal("reloaded a card for an unrelated change", got.Page, tr.hydrated)
			}
		} else if got.Page == nil || len(got.Page.Items) != 1 || got.Page.Items[0].Values["body"] != want || tr.hydrated != 1 {
			t.Fatal("missing card update", got.Page, tr.hydrated)
		}
		s.After, s.Sources = &got.Cursor, got.Sources
	}
	poll("before")
	fCreate(t, repo, p, "TaskNote", map[string]any{"name": "Unrelated"})
	poll("")
	fCreate(t, repo, p, "Note", map[string]any{"name": "Second"})
	poll("")
	if _, err := repo.Update(ctx, p, "Note", first.ID, records.Change{Version: first.Version, Values: map[string]any{"body": "after"}}); err != nil {
		t.Fatal(err)
	}
	poll("after")
	clock := records.Subscription{Object: "Note", Query: &records.Query{Fields: []string{"name"}, FilterText: `createdAt <= $context.now`}}
	timed, err := reader.LiveState(ctx, p, clock, "", nil)
	if err != nil || !timed.UsesClock || timed.Page == nil {
		t.Fatal("time-dependent query", timed, err)
	}
	clock.After, clock.Sources, clock.Refresh = &timed.Cursor, timed.Sources, true
	fresh, err := reader.LiveState(ctx, p, clock, "", nil)
	if err != nil || fresh.Cursor != timed.Cursor || fresh.Page == nil || !fresh.UsesClock {
		t.Fatal("a clock tick must recheck the filter even without a new commit", fresh, err)
	}
	// Force two batches (long text starts at eight). The offset must only
	// skip the first three rows, including when a cursor is returned.
	for range 13 {
		fCreate(t, repo, p, "Note", map[string]any{"name": "sample"})
	}
	q := records.Query{Fields: []string{"body"}, Limit: 15}
	all, err := reader.Query(ctx, p, "Note", q)
	if err != nil || len(all.Items) != 15 {
		t.Fatal(err, len(all.Items))
	}
	q.Limit, q.LiveOffset = 10, 3
	win, err := reader.LiveState(ctx, p, records.Subscription{Object: "Note", Query: &q}, "", nil)
	if err != nil || win.Page == nil || len(win.Page.Items) != 10 || win.Page.NextCursor == "" {
		t.Fatal("multipart viewport", win.Page, err)
	}
	for i, item := range win.Page.Items {
		if item.ID != all.Items[i+3].ID {
			t.Fatal("skipped a row within the window", i)
		}
	}
	q.LiveOffset, q.Cursor = 0, win.Page.NextCursor
	tail, err := reader.Query(ctx, p, "Note", q)
	if err != nil || len(tail.Items) != 2 || tail.Items[0].ID != all.Items[13].ID {
		t.Fatal("next window lost its anchor", tail, err)
	}
}

func TestLiveWindowCost(t *testing.T) {
	repo, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{"fields":{"body":{"type":"long_text"}}}`)},
	})
	ctx := t.Context()
	const size = 10000
	columns := []string{"id", attr("name"), attr("body"), attr("createdAt"), attr("updatedAt"), attr("createdById"), attr("updatedById")}
	stmt := `WITH data AS MATERIALIZED (SELECT ('00000001-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid id FROM generate_series(1,$2::int) n),
 ids AS (INSERT INTO ` + accountIdentities + `(id,object_key) SELECT id,'Note' FROM data RETURNING id),
 versions AS (INSERT INTO ` + lifecycle + `(id,version) SELECT id,1 FROM ids)
 INSERT INTO ` + objectTable("Note") + "(" + strings.Join(columns, ",") + `)
 SELECT id,'Sample','Details',now(),now(),$1,$1 FROM data`
	if _, err := pool.Exec(ctx, stmt, p.SubjectID, size); err != nil {
		t.Fatal(err)
	}
	reader, tr := costReader(t, repo, pool)
	q := records.Query{Fields: []string{"name"}, IncludeTotal: true, Limit: 60, Sort: []records.QuerySort{{Field: "name"}}}
	sub := records.Subscription{Object: "Note", Query: &q}
	window := func(start, wantTotal, counts, offsets int) {
		t.Helper()
		q.LiveOffset = start
		tr.counts, tr.offsets = 0, 0
		before := time.Now()
		state, err := reader.LiveState(ctx, p, sub, "", nil)
		if err != nil || state.Page == nil || state.Page.Total == nil || *state.Page.Total != int64(wantTotal) {
			t.Fatalf("offset %d: page=%+v err=%v", start, state.Page, err)
		}
		if tr.counts != counts || tr.offsets != offsets {
			t.Fatalf("offset %d: COUNT %d, OFFSET %d, want %d/%d", start, tr.counts, tr.offsets, counts, offsets)
		}
		t.Logf("offset %d, COUNT %d, OFFSET %d, %s", start, tr.counts, tr.offsets, time.Since(before))
		if wantTotal == size {
			if len(state.Page.Items) != min(q.Limit, size-start) {
				t.Fatal("incomplete page", start)
			}
			for i, row := range state.Page.Items {
				if row.ID != fmt.Sprintf("00000001-0000-4000-8000-%012d", start+i+1) {
					t.Fatal("wrong window", start, i)
				}
			}
		}
		// Keep only server-issued state, as the WebSocket reader does during reselection.
		sub.Window = state.Window
	}
	window(9000, size, 1, 1)
	window(9060, size, 0, 0)
	q.Fields = []string{"body"}
	window(9060, size, 0, 0)
	window(9090, size, 0, 0)
	window(9123, size, 0, 1)
	window(100, size, 0, 1)
	q.Sort = nil
	window(9000, size, 1, 1)
	window(9060, size, 0, 0)
	window(9120, size, 0, 0)
	window(9980, size, 0, 1)
	window(size, size, 0, 0)
	q.Search = "Missing"
	window(0, 0, 1, 0)
	fCreate(t, repo, p, "Note", map[string]any{"name": "Missing"})
	window(0, 1, 1, 0)
	window(0, 1, 0, 0)
	q.FilterText = "createdAt <= $context.now"
	window(0, 1, 1, 0)
	window(0, 1, 1, 0)

	users := records.Subscription{Object: "User", Query: &records.Query{Fields: []string{"name"}, IncludeTotal: true, Limit: 10}}
	state, err := reader.LiveState(ctx, p, users, "", nil)
	if err != nil || state.Page == nil || state.Page.Total == nil || state.Window != nil {
		t.Fatal("User can change without advancing the record journal", state.Window, err)
	}

}
