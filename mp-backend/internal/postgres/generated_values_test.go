package postgres

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/gofrs/uuid/v5"

	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/redis"
	"mpcrm/internal/testutil/draftredis"
	"mpcrm/resources"
)

const generatedInvoice = `{"fields":{
 "code":{"type":"auto_number","settings":{"prefix":"A-","start":98,"digits":2,"suffix":"Z"}},
 "tracking":{"type":"uuid"},
 "ordered":{"type":"uuid","settings":{"version":7}},
 "machine":{"type":"uuid","settings":{"version":1}},
 "caption":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"tags":[{"id":"serial","kind":"number","digits":5}],"start":42,"source":"INV-{serial} / {{ {serial} * 2 }}"}}},
 "amount":{"type":"expression","settings":{"expressionTemplate":{"tags":[{"id":"serial","kind":"number","digits":1}],"start":8,"source":"{serial} + 1"}}}
 }}`

func invoiceFiles(source string) fstest.MapFS {
	return fstest.MapFS{"definition/objects/Invoice.json": {Data: []byte(source)}}
}

func TestGeneratedValuesConcurrentCreateAndPurge(t *testing.T) {
	repo, _, p := recordFixture(t, invoiceFiles(generatedInvoice))
	ctx := t.Context()
	type result struct {
		row records.Row
		err error
	}
	created := make(chan result, 4)
	start := make(chan struct{})
	for i := range cap(created) {
		go func() {
			<-start
			row, err := repo.Create(ctx, p, "Invoice", records.Change{Values: map[string]any{"name": fmt.Sprint(i)}})
			created <- result{row, err}
		}()
	}
	close(start)
	seen := map[string]records.Row{}
	for range cap(created) {
		v := <-created
		if v.err != nil {
			t.Fatal(v.err)
		}
		seen[fmt.Sprint(v.row.Values["code"])] = v.row
	}
	for i := range cap(created) {
		row := seen[fmt.Sprintf("A-%dZ", 98+i)]
		if row.Values["caption"] != fmt.Sprintf("INV-%05d / %d", 42+i, (42+i)*2) {
			t.Fatal(seen)
		}
	}
	row := seen["A-98Z"]
	if err := repo.Delete(ctx, p, "Invoice", row.ID, row.Version); err != nil {
		t.Fatal(err)
	}
	if err := repo.Purge(ctx, p, "Invoice", row.ID, row.Version+1); err != nil {
		t.Fatal(err)
	}
	if row := fCreate(t, repo, p, "Invoice", map[string]any{"name": "after purge"}); row.Values["code"] != "A-102Z" || row.Values["caption"] != "INV-00046 / 92" {
		t.Fatal(row)
	}
}

func TestGeneratedValuesCleanupRacesSave(t *testing.T) {
	repo, pool, p := recordFixture(t, invoiceFiles(generatedInvoice))
	client, ns := draftredis.Client(t)
	store := redis.NewDraftStore(client, ns)
	repo = repo.WithDraftExpiry(store.DraftExpiry)
	svc := drafts.NewService(store, repo)
	ctx := t.Context()
	d, err := svc.Open(ctx, p, "Invoice", "")
	if err != nil {
		t.Fatal(err)
	}
	ref := records.Ref{Object: "Invoice", ID: d.ID}
	d, err = svc.Patch(ctx, p, ref, d.Revision, records.DraftPatch{Values: map[string]any{"name": "will commit"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, "UPDATE "+draftReservations+" SET expires_at=now()-interval '1 minute'"); err != nil {
		t.Fatal(err)
	}
	// Candidate selection happened before a save consumed both the form
	// and its reservations. Redis now reports a legitimately absent draft.
	called := false
	prune := repo.WithDraftExpiry(func(ctx context.Context, scope string, r records.Ref) (time.Time, error) {
		if called || r != ref {
			t.Fatal("unexpected lookup", r)
		}
		called = true
		row, err := svc.Save(ctx, p, ref, d.Revision)
		if err != nil || row.Values["code"] != "A-98Z" {
			t.Fatal(row, err)
		}
		return store.DraftExpiry(ctx, scope, r)
	})
	if n, err := prune.PruneExpiredReservations(ctx, 250); err != nil || !called || n != 0 {
		t.Fatal(n, called, err)
	}
	if row := fCreate(t, repo, p, "Invoice", map[string]any{"name": "after save"}); row.Values["code"] != "A-99Z" || row.Values["caption"] != "INV-00043 / 86" {
		t.Fatal(row)
	}
}

func TestGeneratedValuesCreateEditAndBackfill(t *testing.T) {
	repo, pool, p := recordFixture(t, invoiceFiles(`{"fields":{}}`))
	ctx := t.Context()
	first := fCreate(t, repo, p, "Invoice", map[string]any{"name": "old"})
	publish := func(source string) {
		t.Helper()
		c, err := metadata.Load(resources.Factory(), invoiceFiles(source))
		if err != nil {
			t.Fatal(err)
		}
		db := &Service{sessionPool: pool}
		if err = db.PublishCatalog(ctx, c, false); err != nil {
			t.Fatal(err)
		}
		repo = db.Records(func() *metadata.Catalog { return c })
	}
	publish(generatedInvoice)
	old, err := repo.Get(ctx, p, "Invoice", first.ID)
	if err != nil || old.Values["code"] != "A-98Z" || old.Values["caption"] != "INV-00042 / 84" || fmt.Sprint(old.Values["amount"]) != "9" {
		t.Fatalf("backfill: %v %v", old, err)
	}
	for key, version := range map[string]byte{"tracking": 4, "ordered": 7, "machine": 1} {
		id, err := uuid.FromString(fmt.Sprint(old.Values[key]))
		if err != nil || id.Version() != version || version == 1 && id[10]&1 == 0 {
			t.Fatal(key, id, err)
		}
		if _, err = repo.Create(ctx, p, "Invoice", records.Change{Values: map[string]any{"name": "cannot write", key: id.String()}}); err == nil {
			t.Fatalf("wrote generated field %s", key)
		}
	}
	second := fCreate(t, repo, p, "Invoice", map[string]any{"name": "new"})
	if second.Values["code"] != "A-99Z" || second.Values["caption"] != "INV-00043 / 86" {
		t.Fatal(second)
	}
	saved, err := repo.Update(ctx, p, "Invoice", second.ID, records.Change{Version: second.Version, Values: map[string]any{"name": "renamed"}})
	if err != nil || saved.Values["code"] != "A-99Z" || saved.Values["caption"] != "INV-00043 / 86" || saved.Values["tracking"] != second.Values["tracking"] {
		t.Fatal(saved, err)
	}
	publish(strings.Replace(generatedInvoice, `"digits":5`, `"digits":1`, 1))
	again, err := repo.Get(ctx, p, "Invoice", first.ID)
	if err != nil || again.Values["tracking"] != old.Values["tracking"] || again.Values["caption"] != "INV-42 / 84" || again.Values["code"] != "A-98Z" {
		t.Fatal(again, err)
	}
	if row := fCreate(t, repo, p, "Invoice", map[string]any{"name": "third"}); row.Values["code"] != "A-100Z" || row.Values["caption"] != "INV-44 / 88" {
		t.Fatal(row)
	}
}

func TestGeneratedValuesRedisReservation(t *testing.T) {
	repo, pool, p := recordFixture(t, invoiceFiles(generatedInvoice))
	ctx := t.Context()
	client, ns := draftredis.Client(t)
	store := redis.NewDraftStore(client, ns)
	repo = repo.WithDraftExpiry(store.DraftExpiry)
	svc := drafts.NewService(store, repo)
	open := func(key, code, caption string) records.DraftView {
		t.Helper()
		d, err := svc.Open(ctx, p, "Invoice", key)
		if err != nil || len(d.Preview) != 1 || d.Preview[0].Values["code"] != code || d.Preview[0].Values["caption"] != caption || len(d.Values) != 0 {
			t.Fatalf("open: %+v %v", d, err)
		}
		return d
	}
	first := open("first", "A-98Z", "INV-00042 / 84")
	same := open("first", "A-98Z", "INV-00042 / 84")
	if same.ID != first.ID || first.Preview[0].Values["ordered"] != same.Preview[0].Values["ordered"] {
		t.Fatal(same)
	}
	ref := records.Ref{Object: "Invoice", ID: first.ID}
	if err := svc.Discard(ctx, p, ref, 1); err != nil {
		t.Fatal(err)
	}
	second := open("", "A-98Z", "INV-00042 / 84")
	if first.Preview[0].Values["tracking"] == second.Preview[0].Values["tracking"] {
		t.Fatal("recycled UUID")
	}
	ref.ID = second.ID
	patch, err := svc.Patch(ctx, p, ref, 1, records.DraftPatch{Values: map[string]any{"name": "draft"}})
	if err != nil || len(patch.Preview) != 1 || patch.Preview[0].Values["code"] != "A-98Z" {
		t.Fatal(patch, err)
	}
	expire := func() {
		t.Helper()
		if _, err := pool.Exec(ctx, "UPDATE "+draftReservations+" SET expires_at=now()-interval '1 minute'"); err != nil {
			t.Fatal(err)
		}
	}
	expire()
	broken := repo.WithDraftExpiry(func(context.Context, string, records.Ref) (time.Time, error) {
		return time.Time{}, records.ErrUnavailable
	})
	if _, err := broken.PruneExpiredReservations(ctx, 250); !errors.Is(err, records.ErrUnavailable) {
		t.Fatal(err)
	}
	if n, err := repo.PruneExpiredReservations(ctx, 250); err != nil || n != 6 {
		t.Fatal(n, err)
	}
	get, err := svc.Get(ctx, p, ref)
	if err != nil || len(get.Preview) != 1 || get.Preview[0].Values["caption"] != "INV-00042 / 84" {
		t.Fatal(get, err)
	}
	for range 2 {
		row, err := svc.Save(ctx, p, ref, patch.Revision)
		if err != nil || row.Values["code"] != "A-98Z" || row.Values["caption"] != "INV-00042 / 84" || row.Values["tracking"] != second.Preview[0].Values["tracking"] {
			t.Fatal(row, err)
		}
	}
	third := open("", "A-99Z", "INV-00043 / 86")
	ref.ID = third.ID
	if err := store.Discard(ctx, drafts.ForPrincipal(p), ref, 1); err != nil {
		t.Fatal(err)
	}
	expire()
	if n, err := repo.PruneExpiredReservations(ctx, 250); err != nil || n != 6 {
		t.Fatal(n, err)
	}
	next := open("", "A-99Z", "INV-00043 / 86")
	if err := svc.Discard(ctx, p, records.Ref{Object: "Invoice", ID: next.ID}, 1); err != nil {
		t.Fatal(err)
	}
}
