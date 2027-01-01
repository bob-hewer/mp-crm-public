package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func TestRecordHistoryGraphAndLifecycle(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Customer.json": {Data: []byte(`{"fields":{
 "orders":{"type":"relation_many"},
 "total":{"type":"rollup","settings":{"materialized":true,"calculation":{"path":"orders.cost","aggregate":"sum"}}}
 },"relations":{"orders":{"targets":["Purchase"],"inverseOf":"customer"}}}`)},
		"definition/objects/Purchase.json": {Data: []byte(`{"fields":{"customer":{"type":"relation"},"cost":{"type":"decimal"}},
 "relations":{"customer":{"targets":["Customer"],"cascadeDelete":true}}}`)},
	})
	a := fCreate(t, r, p, "Customer", map[string]any{"name": "A"})
	b := fCreate(t, r, p, "Customer", map[string]any{"name": "B"})
	order := fCreate(t, r, p, "Purchase", map[string]any{"name": "Order", "customerId": a.ID, "cost": "4.15"})
	owner := records.Ref{Object: "Customer", ID: a.ID}
	ref := records.Ref{Object: "Purchase", ID: order.ID}
	page := func(ref records.Ref, q records.HistoryQuery) records.HistoryPage {
		t.Helper()
		h, err := r.History(ctx, p, ref, q)
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	h := page(owner, records.HistoryQuery{})
	if len(h.Items) != 2 || h.Items[0].After["total"] != "4.15" || h.Items[0].ActorID != p.SubjectID || h.Items[0].Version != 2 ||
		h.Items[1].After["name"] != "A" || h.Items[1].Action != "create" || h.Items[1].At.IsZero() {
		t.Fatalf("insert and inverse history %+v", h)
	}
	ids := h.Items[0].After["orders"].([]any)
	if len(ids) != 1 || ids[0].(map[string]any)["id"] != order.ID || len(ids[0].(map[string]any)) != 1 {
		t.Fatalf("inverse should include only identity: %v", ids)
	}
	start := h.Items[0].EventID
	update := func(values map[string]any) {
		t.Helper()
		var err error
		order, err = r.Update(ctx, p, ref.Object, ref.ID, records.Change{Version: order.Version, Values: values})
		if err != nil {
			t.Fatal(err)
		}
	}
	update(map[string]any{"cost": "11.10"})
	h = page(owner, records.HistoryQuery{Limit: 1, Field: "total", Action: "update", ActorID: p.SubjectID})
	if len(h.Items) != 1 || h.NextBefore != h.Items[0].EventID || h.Items[0].Before["total"] != "4.15" || h.Items[0].After["total"] != "11.1" || len(h.Items[0].After) != 1 {
		t.Fatalf("recalculation %+v", h)
	}
	next := page(owner, records.HistoryQuery{Before: h.NextBefore, Field: "total", Action: "update"})
	if len(next.Items) != 1 || next.Items[0].EventID != start || next.NextBefore != 0 {
		t.Fatal(next)
	}
	update(map[string]any{"customerId": b.ID})
	move := page(ref, records.HistoryQuery{Field: "customer", Action: "update"})
	if len(move.Items) != 1 || move.Items[0].Before["customerId"] != a.ID || move.Items[0].After["customerId"] != b.ID {
		t.Fatal(move)
	}
	change := move.Items[0].RelationChanges["customer"]
	if len(change.Removed) != 1 || len(change.Added) != 1 || change.Removed[0].Name != "A" || change.Added[0].Name != "B" {
		t.Fatalf("replacement: %+v", change)
	}
	inverse := page(owner, records.HistoryQuery{Field: "orders", Limit: 1}).Items[0].RelationChanges["orders"]
	if len(inverse.Removed) != 1 || inverse.Removed[0].Name != "Order" || len(inverse.Added) != 0 {
		t.Fatalf("inverse: %+v", inverse)
	}
	live, err := r.Changes(ctx, p, owner, start, 1)
	if err != nil || !live.More || len(live.Items) != 1 || live.Items[0].EventID != h.Items[0].EventID || live.Cursor != live.Items[0].EventID {
		t.Fatal(live, err)
	}
	live, err = r.Changes(ctx, p, owner, live.Cursor, 1)
	if err != nil || live.More || len(live.Items) != 1 || live.Items[0].Version != 4 || live.Items[0].ID != a.ID {
		t.Fatal(live, err)
	}
	before, err := r.ChangeHead(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.PreviewLifecycle(ctx, p, "Customer", b.ID, "delete", 2); err != nil {
		t.Fatal(err)
	}
	if err := r.Delete(ctx, p, "Customer", b.ID, 1); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
	if head, err := r.ChangeHead(ctx); err != nil || before != head {
		t.Fatalf("uncommitted events: %d %d %v", before, head, err)
	}
	if err := r.Delete(ctx, p, "Customer", b.ID, 2); err != nil {
		t.Fatal(err)
	}
	if deleted := page(ref, records.HistoryQuery{Action: "delete"}); len(deleted.Items) != 1 || deleted.Items[0].Version != 4 {
		t.Fatal(deleted)
	}
	if _, err := r.Restore(ctx, p, "Customer", b.ID, 3); err != nil {
		t.Fatal(err)
	}
	if restored := page(ref, records.HistoryQuery{Action: "restore"}); len(restored.Items) != 1 || restored.Items[0].Version != 5 {
		t.Fatal(restored)
	}
	if err := r.Archive(ctx, p, ref.Object, ref.ID, 5); err != nil {
		t.Fatal(err)
	}
	if err := r.Purge(ctx, p, ref.Object, ref.ID, 6); err != nil {
		t.Fatal(err)
	}
	if _, err := r.History(ctx, p, ref, records.HistoryQuery{}); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	if _, err := r.Changes(ctx, p, ref, 0, 10); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	var purged bool
	if err := pool.QueryRow(ctx, `SELECT count(*)=1 AND bool_and(
 action='purge' AND version=6 AND values_before='{}' AND values_after='{}')
 FROM `+recordChanges+` WHERE record_id=$1`, ref.ID).Scan(&purged); err != nil || !purged {
		t.Fatal("expected only a value-free purge marker with the last version", err)
	}
	if _, err := r.Create(ctx, p, ref.Object, records.Change{ID: ref.ID, Values: map[string]any{"name": "new"}}); err != nil {
		t.Fatal(err)
	}
	if fresh := page(ref, records.HistoryQuery{}); len(fresh.Items) != 1 || fresh.Items[0].After["name"] != "new" {
		t.Fatalf("new identity inherited previous data: %+v", fresh)
	}
	if stale := page(owner, records.HistoryQuery{Field: "orders"}); len(stale.Items) != 0 {
		t.Fatal("old reference exposed for reused UUID", stale)
	}
}

func TestRecordHistoryIndependentUpdatesCommitWithoutRetry(t *testing.T) {
	for _, tc := range []struct {
		object, field, value string
	}{
		{"Note", "name", "new"},
		{"Task", "name", "new"},
		{"Task", "deadline", "2028-04-04T11:00:00Z"},
	} {
		t.Run(tc.object+"/"+tc.field, func(t *testing.T) {
			independentUpdates(t, tc.object, tc.field, tc.value)
		})
	}
}

func independentUpdates(t *testing.T, object, field, value string) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	// Use distant keys in a populated table so single-row lookups have
	// disjoint read sets. A scan of lifecycle reads both writers' versions.
	columns := []string{"id", attr("name"), attr("createdAt"), attr("updatedAt"), attr("createdById"), attr("updatedById")}
	values := "id,'old',now(),now(),$1,$1"
	if object == "Task" {
		columns = append(columns, attr("status"))
		values += ",'open'"
	}
	stmt := `WITH ids AS (
 INSERT INTO ` + accountIdentities + `(id,object_key)
 SELECT ('00000001-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid,$2 FROM generate_series(1,3000) n RETURNING id
), versions AS (INSERT INTO ` + lifecycle + `(id,version) SELECT id,1 FROM ids)
 INSERT INTO ` + objectTable(object) + "(" + strings.Join(columns, ",") + ") SELECT " + values + " FROM ids"
	if _, err := pool.Exec(ctx, stmt, p.SubjectID, object); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{objectTable(object), accountIdentities, lifecycle} {
		if _, err := pool.Exec(ctx, "ANALYZE "+table); err != nil {
			t.Fatal(err)
		}
	}

	const first, second = "00000001-0000-4000-8000-000000000001", "00000001-0000-4000-8000-000000003000"
	// Keep the first edit uncommitted while the second transaction appends
	// its history. Neither transaction may hide a serialization failure by retrying.
	edit := func(tx *recordTx, id string) error {
		writer := RecordRepository{transaction: tx}
		_, err := writer.Update(ctx, p, object, id, records.Change{Version: 1, Values: map[string]any{field: value}})
		return err
	}
	err := r.run(ctx, p, func(a *recordTx) error {
		if err := edit(a, first); err != nil {
			return err
		}
		return r.run(ctx, p, func(b *recordTx) error { return edit(b, second) })
	})
	if err != nil {
		t.Fatal(err)
	}
	page, err := r.Changes(ctx, p, records.Ref{Object: object}, 0, 2)
	if err != nil || page.More || len(page.Items) != 2 || page.Items[0].ID != second || page.Items[1].ID != first ||
		page.Items[0].Version != 2 || page.Items[1].Version != 2 {
		t.Fatal(page, err)
	}
}

func TestRecordHistoryRechecksCurrentPermissions(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Deal.json": {Data: []byte(`{"fields":{"owner":{"type":"relation"},"amount":{"type":"currency"},"memo":{"type":"short_text"},"peer":{"type":"relation"}},"relations":{"owner":{"targets":["User"]},"peer":{"targets":["Deal"]}}}`)},
	})
	reader, role := costActor(t, r, admin)
	auditor := discussionMember(t, r, admin, "audit.reader")
	auditRole := fCreate(t, r, admin, "Role", map[string]any{"key": "inspect", "name": "Inspect",
		"users": []any{map[string]any{"id": auditor.SubjectID}}})
	hidden := fCreate(t, r, admin, "Deal", map[string]any{"name": "private target"})
	card := fCreate(t, r, admin, "Deal", map[string]any{"name": "allowed", "amountValue": "100.01", "amountCurrency": "RUB", "memo": "secret", "ownerId": reader.SubjectID, "peerId": hidden.ID})
	ref := records.Ref{Object: "Deal", ID: card.ID}
	patch := func(values map[string]any) {
		t.Helper()
		var err error
		card, err = r.Update(ctx, admin, ref.Object, card.ID, records.Change{Version: card.Version, Values: values})
		if err != nil {
			t.Fatal(err)
		}
	}
	patch(map[string]any{"memo": "earlier secret", "name": "revised"})
	patch(map[string]any{"memo": "new secret"})
	grant := records.RoleGrant{RoleID: role, Action: "read", Scope: "own", AttributeAccess: map[string]metadata.AccessLevel{"amountCurrency": metadata.AccessNone}}
	feed := records.RoleGrant{RoleID: role, Action: "read_feed", Scope: "own", FieldAccess: map[string]metadata.AccessLevel{"memo": metadata.AccessNone}}
	publish := func(grants ...records.RoleGrant) {
		t.Helper()
		if err := r.publishACL(ctx, admin, "Deal", records.ObjectACL{OwnerField: "owner", Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	publish(grant, feed)
	if _, err := r.Audit(ctx, reader, ref, records.HistoryQuery{}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("a card feed grant does not grant administrative audit access", err)
	}
	if _, err := r.Audit(ctx, auditor, ref, records.HistoryQuery{}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("missing audit permission", err)
	}
	audit, err := r.Audit(ctx, admin, records.Ref{}, records.HistoryQuery{Limit: 1})
	if err != nil || len(audit.Items) != 1 || audit.Items[0].ID != card.ID || audit.Items[0].Object != "Deal" ||
		audit.Items[0].After["memo"] != "new secret" || audit.NextBefore != audit.Items[0].EventID {
		t.Fatal(audit, err)
	}
	previous, err := r.Audit(ctx, admin, records.Ref{Object: "Deal"}, records.HistoryQuery{Before: audit.NextBefore})
	if err != nil || len(previous.Items) != 3 || previous.Items[0].After["name"] != "revised" || previous.Items[2].ID != hidden.ID {
		t.Fatal(previous, err)
	}
	events, err := r.Audit(ctx, admin, records.Ref{ID: card.ID}, records.HistoryQuery{})
	if err != nil {
		t.Fatal(err)
	}
	cardHistory, err := r.History(ctx, admin, ref, records.HistoryQuery{})
	left, _ := json.Marshal(events)
	right, _ := json.Marshal(cardHistory)
	if err != nil || string(left) != string(right) {
		t.Fatal("audit differs from the authorized card history", events, cardHistory, err)
	}
	if other, err := r.Audit(ctx, admin, records.Ref{Object: "Role", ID: card.ID}, records.HistoryQuery{}); err != nil || len(other.Items) != 0 {
		t.Fatal(other, err)
	}
	// Grant the same permission to a human and an API user. Only a human
	// session can open the browser audit, and the feed ACL still applies.
	r.publishAdminPolicy(t, "audit", `{"inspect":{"read":{}},"writer":{"read":{}}}`)
	readerGrant, readerFeed := grant, feed
	readerGrant.RoleID, readerFeed.RoleID = auditRole.ID, auditRole.ID
	readerGrant.Scope = "all"
	readerFeed.Scope = "all"
	publish(grant, feed, readerGrant, readerFeed)
	if _, err := r.Audit(ctx, reader, ref, records.HistoryQuery{}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("API user opened the browser audit", err)
	}
	delegated, err := r.Audit(ctx, auditor, records.Ref{Object: "Deal"}, records.HistoryQuery{Limit: 1})
	if err != nil || len(delegated.Items) != 1 || delegated.NextBefore == 0 || delegated.Items[0].ID != card.ID ||
		delegated.Items[0].After["name"] != "revised" || len(delegated.Items[0].After) != 1 || len(delegated.Items[0].Before) != 1 {
		t.Fatal("delegated audit did not apply the feed field mask", delegated, err)
	}
	readerFeed.Scope = "own"
	publish(grant, feed, readerGrant, readerFeed)
	if denied, err := r.Audit(ctx, auditor, ref, records.HistoryQuery{}); err != nil || len(denied.Items) != 0 {
		t.Fatal("audit permission bypassed row ownership", denied, err)
	}
	publish(grant, feed, readerGrant)
	if denied, err := r.Audit(ctx, auditor, records.Ref{}, records.HistoryQuery{}); err != nil || len(denied.Items) != 0 || denied.NextBefore != 0 {
		t.Fatal("audit permission bypassed feed revocation", denied, err)
	}
	h, err := r.History(ctx, reader, ref, records.HistoryQuery{Limit: 1})
	if err != nil || len(h.Items) != 1 || h.Items[0].After["name"] != "revised" || h.Items[0].Before["name"] != "allowed" || len(h.Items[0].Before) != 1 || len(h.Items[0].After) != 1 || h.NextBefore == 0 {
		t.Fatal(h, err)
	}
	h, err = r.History(ctx, reader, ref, records.HistoryQuery{Before: h.NextBefore})
	if err != nil || len(h.Items) != 1 || h.Items[0].After["amountValue"] != "100.01" || len(h.Items[0].After) != 2 || h.Items[0].ActorID != "" {
		t.Fatal(h, err)
	}
	for _, q := range []records.HistoryQuery{{Field: "memo"}, {Field: "amountCurrency"}, {Field: "peer"}, {ActorID: admin.SubjectID}} {
		if h, err := r.History(ctx, reader, ref, q); err != nil || len(h.Items) != 0 || h.NextBefore != 0 {
			t.Fatal("filter exposed hidden change", q, h, err)
		}
	}
	live, err := r.Changes(ctx, reader, records.Ref{Object: "Deal"}, 0, 20)
	if err != nil || len(live.Items) != 3 {
		t.Fatal(live, err)
	}
	raw, _ := json.Marshal(live.Items)
	if strings.Contains(string(raw), hidden.ID) || strings.Contains(string(raw), "secret") {
		t.Fatalf("private event %s", raw)
	}
	publish(grant)
	if _, err := r.History(ctx, reader, ref, records.HistoryQuery{}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("feed read after revoke", err)
	}
	publish(grant, feed)
	visible := fCreate(t, r, admin, "Deal", map[string]any{"name": "visible", "ownerId": reader.SubjectID})
	patch(map[string]any{"peerId": visible.ID})
	patch(map[string]any{"peerId": hidden.ID})
	peers, err := r.History(ctx, reader, ref, records.HistoryQuery{Field: "peer"})
	if err != nil || len(peers.Items) != 2 || !peers.Items[0].RelationChanges["peer"].HiddenAfter || !peers.Items[1].RelationChanges["peer"].HiddenBefore {
		t.Fatal(peers, err)
	}
	raw, _ = json.Marshal(peers)
	if strings.Contains(string(raw), hidden.ID) || strings.Contains(string(raw), "private target") {
		t.Fatalf("restricted peer: %s", raw)
	}
	live.Cursor, err = r.ChangeHead(ctx)
	if err != nil {
		t.Fatal(err)
	}
	patch(map[string]any{"ownerId": admin.SubjectID})
	if _, err := r.History(ctx, reader, ref, records.HistoryQuery{}); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("old owner", err)
	}
	if _, err := r.Changes(ctx, reader, ref, live.Cursor, 20); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("still subscribed", err)
	}
	if empty, err := r.Changes(ctx, reader, records.Ref{Object: "Deal"}, live.Cursor, 20); err != nil || len(empty.Items) != 0 || empty.Cursor <= live.Cursor {
		t.Fatal(empty, err)
	}
}

// Hold the first real writer after allocating a change ID and before COMMIT.
type holdHistoryCommit struct {
	paused  chan struct{}
	release chan struct{}
}

func (h *holdHistoryCommit) TraceQueryStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	if strings.EqualFold(d.SQL, "commit") {
		select {
		case h.paused <- struct{}{}:
		default:
		}
		select {
		case <-h.release:
		case <-ctx.Done():
		}
	}
	return ctx
}
func (*holdHistoryCommit) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func TestRecordHistoryCommitOrderAndSignals(t *testing.T) {
	r, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	h := &holdHistoryCommit{make(chan struct{}, 1), make(chan struct{})}
	config := pool.Config()
	config.ConnConfig.Tracer = h
	db, err := pgxpool.NewWithConfig(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	writer := (&Service{sessionPool: db}).Records(r.snapshot)
	wake, done := make(chan string, 10), make(chan error, 1)
	go func() { done <- r.WatchChanges(ctx, func(source string) { wake <- source }) }()
	wait := func() string {
		t.Helper()
		select {
		case err := <-done:
			t.Fatal(err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case source := <-wake:
			return source
		}
		return ""
	}
	if wait() != "" {
		t.Fatal("initial refresh must reach every subscriber")
	}
	if _, err = pool.Exec(ctx, "NOTIFY mpcrm_collaboration_changes"); err != nil {
		t.Fatal(err)
	}
	if wait() != "" {
		t.Fatal("collaboration refresh must reach every subscriber")
	}
	listener, err := pgx.ConnectConfig(ctx, pool.Config().ConnConfig.Copy())
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close(context.Background())
	if _, err = listener.Exec(ctx, "LISTEN mpcrm_record_changes"); err != nil {
		t.Fatal(err)
	}
	results := make(chan error, 2)
	create := func(repo *RecordRepository, id string) {
		_, err := repo.Create(ctx, p, "Note", records.Change{ID: id, Values: map[string]any{"name": "private"}})
		results <- err
	}
	first, second := records.NewID(), records.NewID()
	go create(writer, first)
	select {
	case <-h.paused:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	case err := <-results:
		t.Fatal(err)
	}
	go create(r, second)
	for {
		var blocked bool
		err = pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_catalog.pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND locktype='advisory' AND NOT granted)`).Scan(&blocked)
		if err != nil {
			t.Fatal(err)
		}
		if blocked {
			break
		}
		select {
		case err := <-results:
			t.Fatal("second writer escaped before first commit", err)
		case <-time.After(5 * time.Millisecond):
		}
	}
	if head, err := r.ChangeHead(ctx); err != nil || head != 0 {
		t.Fatal(head, err)
	}
	close(h.release)
	for i := range 2 {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
		if source := wait(); i == 0 && source != "Note" {
			t.Fatal("missing record source", source)
		}
		n, err := listener.WaitForNotification(ctx)
		if err != nil || n.Payload != "" {
			t.Fatal(n, err)
		}
	}
	page, err := r.Changes(ctx, p, records.Ref{Object: "Note"}, 0, 1)
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != first || !page.More {
		t.Fatal(page, err)
	}
	rest, err := r.Changes(ctx, p, records.Ref{Object: "Note"}, page.Cursor, 1)
	if err != nil || len(rest.Items) != 1 || rest.Items[0].ID != second || rest.More || rest.Cursor <= page.Cursor {
		t.Fatal(rest, err)
	}
	// A visibility-only commit must wake listeners without a later record write.
	if err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		return bumpRecordACLRevision(ctx, tx)
	}); err != nil {
		t.Fatal(err)
	}
	if source := wait(); source != "" {
		t.Fatal("standalone ACL revision requires global refresh", source)
	}
	// A changed grant can affect a subscription to a different object.
	if _, err := pool.Exec(ctx, "UPDATE "+accountRegistration+" SET acl_revision=acl_revision+1 WHERE singleton"); err != nil {
		t.Fatal(err)
	}
	create(r, records.NewID())
	if err := <-results; err != nil {
		t.Fatal(err)
	}
	if source := wait(); source != "" {
		t.Fatal("ACL revision requires global refresh", source)
	}
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestRecordHistoryIncrementalMembership(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, typeFixture())
	create := func(object string) records.Ref {
		row := fCreate(t, repo, p, object, map[string]any{"name": object})
		return records.Ref{Object: object, ID: row.ID}
	}
	anchor, sibling, order, project := create("Activity"), create("Activity"), create("Order"), create("Project")
	version := int64(1)
	change := func(key string, target records.Ref, add bool, before, after string) {
		t.Helper()
		row, err := repo.ChangeLink(ctx, p, anchor.Object, anchor.ID, key, target, add, version)
		if err != nil {
			t.Fatal(key, err)
		}
		version = row.Version
		page, err := repo.History(ctx, p, anchor, records.HistoryQuery{Field: key, Limit: 1})
		if err != nil || len(page.Items) != 1 || page.Items[0].Version != version {
			t.Fatal(key, page, err)
		}
		got := page.Items[0]
		delta := got.RelationChanges[key]
		changed := delta.Added
		if !add {
			changed = delta.Removed
		}
		if len(changed) != 1 || changed[0].Object != target.Object || changed[0].ID != target.ID || delta.HiddenBefore || delta.HiddenAfter {
			t.Errorf("%s: %+v", key, delta)
		}
		for _, test := range []struct {
			values map[string]any
			want   string
		}{{got.Before, before}, {got.After, after}} {
			raw, err := json.Marshal(test.values)
			if err != nil || string(raw) != test.want {
				t.Errorf("%s %s want %s: %v", key, raw, test.want, err)
			}
		}
	}
	single := `{"relatedId":"` + sibling.ID + `"}`
	change("related", sibling, true, `{"relatedId":null}`, single)
	change("related", sibling, false, single, `{"relatedId":null}`)
	list := `{"items":[{"id":"` + sibling.ID + `"}]}`
	change("items", sibling, true, `{"items":[]}`, list)
	change("items", sibling, false, list, `{"items":[]}`)
	parentOrder := `{"parentId":"` + order.ID + `","parentParentType":"Order"}`
	parentProject := `{"parentId":"` + project.ID + `","parentParentType":"Project"}`
	change("parent", order, true, `{"parentId":null,"parentParentType":null}`, parentOrder)
	change("parent", project, true, parentOrder, parentProject)
	orderLink := `{"id":"` + order.ID + `","parentType":"Order"}`
	projectLink := `{"id":"` + project.ID + `","parentType":"Project"}`
	both := `{"links":[` + orderLink + `,` + projectLink + `]}`
	one := `{"links":[` + orderLink + `]}`
	change("links", order, true, `{"links":[]}`, one)
	change("links", project, true, one, both)
	change("links", project, false, both, one)
}

func TestRecordHistoryHonorsShowInFeed(t *testing.T) {
	r, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Topic.json": {Data: []byte(`{"fields":{"note":{"type":"short_text","settings":{"showInFeed":false}}}}`)}})
	row := fCreate(t, r, p, "Topic", map[string]any{"name": "Topic", "note": "Card only"})
	page, err := r.History(t.Context(), p, records.Ref{Object: "Topic", ID: row.ID}, records.HistoryQuery{})
	if err != nil || len(page.Items) != 1 || page.Items[0].After["name"] != "Topic" || page.Items[0].After["note"] != nil || row.Values["note"] != "Card only" {
		t.Fatalf("history and record: %v %+v %+v", err, page, row)
	}
}
