package redis

import (
	"context"
	"crypto/rand"
	"errors"
	"sync"
	"testing"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/records"
	"mpcrm/internal/testutil/draftredis"
)

func commitDelta(ctx context.Context, s *DraftStore, owner drafts.Owner, before drafts.Snapshot, delta drafts.Patch) (drafts.Snapshot, error) {
	next, prepared, err := drafts.PreparePatch(before, delta)
	if err != nil {
		return drafts.Snapshot{}, err
	}
	return next, s.CommitPatch(ctx, owner, prepared)
}

func TestDraftExpiryDoesNotKeepReservationAlive(t *testing.T) {
	c, ns := draftredis.Client(t)
	s := NewDraftStore(c, ns)
	ctx := t.Context()
	owner := drafts.ForPrincipal(access.Principal{SubjectID: records.NewID()})
	d, err := s.Allocate(ctx, owner, "Invoice", "")
	if err != nil {
		t.Fatal(err)
	}
	ref := records.Ref{Object: "Invoice", ID: d.ID}
	deadline := time.Now().Add(2 * time.Minute).Truncate(time.Millisecond)
	if err = c.PExpireAt(ctx, s.key(owner, ref), deadline).Err(); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		got, err := s.DraftExpiry(ctx, owner.Scope(), ref)
		if err != nil || !got.Equal(deadline) {
			t.Fatal(got, deadline, err)
		}
	}
	if err = c.Persist(ctx, s.key(owner, ref)).Err(); err != nil {
		t.Fatal(err)
	}
	if _, err = s.DraftExpiry(ctx, owner.Scope(), ref); !errors.Is(err, records.ErrUnavailable) {
		t.Fatal(err)
	}
	if err = c.Del(ctx, s.key(owner, ref)).Err(); err != nil {
		t.Fatal(err)
	}
	if at, err := s.DraftExpiry(ctx, owner.Scope(), ref); err != nil || !at.IsZero() {
		t.Fatal(at, err)
	}
	cancelled, stop := context.WithCancel(ctx)
	stop()
	if _, err = s.DraftExpiry(cancelled, owner.Scope(), ref); !errors.Is(err, records.ErrUnavailable) {
		t.Fatal(err)
	}
}
func TestRedisDraftIsolationMergeAndAtomicCAS(t *testing.T) {
	c, namespace := draftredis.Client(t)
	s := NewDraftStore(c, namespace)
	ctx := t.Context()
	principal := access.Principal{SubjectID: records.NewID()}
	web := drafts.ForPrincipal(principal)
	a, e := s.Allocate(ctx, web, "Payment", "open-key")
	if e != nil {
		t.Fatal(e)
	}
	ref := records.Ref{Object: "Payment", ID: a.ID}
	if a.Revision != 1 || a.Root.ID != a.ID || !a.ExpiresAt.After(time.Now().Add(23*time.Hour)) {
		t.Fatal(a)
	}
	second := NewDraftStore(c, namespace)
	copy, e := second.Allocate(ctx, web, "Payment", "open-key")
	if e != nil || copy.ID != a.ID || copy.Revision != 1 {
		t.Fatal(copy, e)
	}
	if _, e = s.Allocate(ctx, web, "Line", "open-key"); !errors.Is(e, records.ErrReplayKeyConflict) {
		t.Fatal(e)
	}
	for _, o := range []drafts.Owner{drafts.ForPrincipal(access.Principal{SubjectID: records.NewID()}), drafts.ForPrincipal(access.Principal{SubjectID: principal.SubjectID, KeyID: "key-a"})} {
		if _, e = s.Get(ctx, o, ref); !errors.Is(e, records.ErrNotFound) {
			t.Fatalf("cross-owner read: %v", e)
		}
	}
	keyOwner := drafts.ForPrincipal(access.Principal{SubjectID: principal.SubjectID, KeyID: "key-a"})
	keyed, e := s.Allocate(ctx, keyOwner, "Payment", "open-key")
	if e != nil || keyed.ID == a.ID {
		t.Fatal(keyed, e)
	}
	if _, e = s.Get(ctx, drafts.ForPrincipal(access.Principal{SubjectID: principal.SubjectID, KeyID: "key-b"}), records.Ref{Object: "Payment", ID: keyed.ID}); !errors.Is(e, records.ErrNotFound) {
		t.Fatal("other integration key could read", e)
	}
	if _, e = NewDraftStore(c, namespace+"-other").Get(ctx, web, ref); !errors.Is(e, records.ErrNotFound) {
		t.Fatal("install collision", e)
	}
	var wg sync.WaitGroup
	results := make(chan error, 8)
	for i := range 8 {
		wg.Go(func() {
			_, e := commitDelta(ctx, s, web, a, drafts.Patch{Values: map[string]any{"item": i}})
			results <- e
		})
	}
	wg.Wait()
	close(results)
	wins := 0
	for e := range results {
		if e == nil {
			wins++
		} else if !errors.Is(e, drafts.ErrRevision) {
			t.Error(e)
		}
	}
	if wins != 1 {
		t.Fatalf("%d writers won the same revision", wins)
	}
	updated, e := s.Get(ctx, web, ref)
	if e != nil || updated.Revision != 2 {
		t.Fatal(updated, e)
	}
	copy, e = s.Allocate(ctx, web, "Payment", "open-key")
	if e != nil || copy.ID != a.ID || copy.Revision != 1 || len(copy.Root.Values) != 0 {
		t.Fatal("idempotent open exposed later edits", copy, e)
	}
	if e = s.Discard(ctx, web, ref, 1); !errors.Is(e, drafts.ErrRevision) {
		t.Fatal(e)
	}
	if e = s.Discard(ctx, web, ref, 2); e != nil {
		t.Fatal(e)
	}
	if _, e = s.Get(ctx, web, ref); !errors.Is(e, records.ErrNotFound) {
		t.Fatal(e)
	}
	copy, e = s.Allocate(ctx, web, "Payment", "open-key")
	if e != nil || copy.ID != a.ID {
		t.Fatal(copy, e)
	}
	if _, e = s.Get(ctx, web, ref); !errors.Is(e, records.ErrNotFound) {
		t.Fatal("discarded ID resurrected", e)
	}
}
func TestRedisDraftCommitFencingAndRecovery(t *testing.T) {
	c, n := draftredis.Client(t)
	s := NewDraftStore(c, n)
	ctx := t.Context()
	o := drafts.ForPrincipal(access.Principal{SubjectID: records.NewID()})
	a, e := s.Allocate(ctx, o, "Payment", "")
	if e != nil {
		t.Fatal(e)
	}
	ref := records.Ref{Object: "Payment", ID: a.ID}
	freeze, e := s.BeginCommit(ctx, o, ref, 1)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = commitDelta(ctx, s, o, a, drafts.Patch{}); !errors.Is(e, drafts.ErrFrozen) {
		t.Fatal(e)
	}
	if e = s.Discard(ctx, o, ref, 1); !errors.Is(e, drafts.ErrFrozen) {
		t.Fatal(e)
	}
	takeover, e := NewDraftStore(c, n).BeginCommit(ctx, o, ref, 1)
	if e != nil || takeover.Token == freeze.Token {
		t.Fatal("inflight recovery", e)
	}
	if e = s.CheckCommit(ctx, freeze); !errors.Is(e, drafts.ErrFrozen) {
		t.Fatal("stale claim", e)
	}
	if e = s.FinishCommit(ctx, freeze, drafts.RolledBack); !errors.Is(e, drafts.ErrFrozen) {
		t.Fatal("stale rollback reopened draft", e)
	}
	if e = s.CheckCommit(ctx, takeover); e != nil {
		t.Fatal(e)
	}
	if e = s.FinishCommit(ctx, takeover, drafts.RolledBack); e != nil {
		t.Fatal(e)
	}
	if _, e = commitDelta(ctx, s, o, a, drafts.Patch{Values: map[string]any{"name": "repair"}}); e != nil {
		t.Fatal(e)
	}
	final, e := s.BeginCommit(ctx, o, ref, 2)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.FinishCommit(ctx, final, drafts.Committed); e != nil {
		t.Fatal(e)
	}
	if _, e = s.Get(ctx, o, ref); !errors.Is(e, records.ErrNotFound) {
		t.Fatal("final state retained", e)
	}
}
func TestDraftTTLSlidesOnAccessAndAllocationReceiptNeverReopensExpiredUUID(t *testing.T) {
	c, n := draftredis.Client(t)
	s := NewDraftStore(c, n)
	ctx := t.Context()
	o := drafts.ForPrincipal(access.Principal{SubjectID: records.NewID()})
	key := rand.Text()
	a, e := s.Allocate(ctx, o, "Payment", key)
	if e != nil {
		t.Fatal(e)
	}
	ref := records.Ref{Object: "Payment", ID: a.ID}
	// Shorten the disposable key's drafts.TTL, without making timing depend on a sleep.
	k := s.key(o, ref)
	if e = c.PExpire(ctx, k, time.Minute).Err(); e != nil {
		t.Fatal(e)
	}
	if _, e = s.Get(ctx, o, ref); e != nil {
		t.Fatal(e)
	}
	ttl, e := c.PTTL(ctx, k).Result()
	if e != nil || ttl < 23*time.Hour || ttl > 24*time.Hour {
		t.Fatal(ttl, e)
	}
	if e = c.PExpire(ctx, k, 0).Err(); e != nil {
		t.Fatal(e)
	}
	if _, e = s.Get(ctx, o, ref); !errors.Is(e, records.ErrNotFound) {
		t.Fatal(e)
	}
	again, e := s.Allocate(ctx, o, "Payment", key)
	if e != nil || again.ID != a.ID {
		t.Fatal(again, e)
	}
	if _, e = s.Get(ctx, o, ref); !errors.Is(e, records.ErrNotFound) {
		t.Fatal("expired state reopened", e)
	}
}

func TestDraftRejectedPatchCannotAdvanceRevisionOrDropRelated(t *testing.T) {
	c, n := draftredis.Client(t)
	s := NewDraftStore(c, n)
	ctx := t.Context()
	o := drafts.ForPrincipal(access.Principal{SubjectID: records.NewID()})
	a, e := s.Allocate(ctx, o, "Deal", "")
	if e != nil {
		t.Fatal(e)
	}
	ref := records.Ref{Object: "Deal", ID: a.ID}
	id := records.NewID()
	a, e = commitDelta(ctx, s, o, a, drafts.Patch{Values: map[string]any{"name": "unchanged"}, Related: []records.Node{{ID: id, Object: "Item", Version: 4}}})
	if e != nil {
		t.Fatal(e)
	}
	if _, e = commitDelta(ctx, s, o, a, drafts.Patch{Values: map[string]any{"name": "bad"}, RemoveRelated: []string{records.NewID()}}); !errors.Is(e, records.ErrInvalid) {
		t.Fatal(e)
	}
	got, e := s.Get(ctx, o, ref)
	if e != nil || a.Revision != got.Revision || got.Root.Values["name"] != "unchanged" || len(got.Related) != 1 || got.Related[0].ID != id {
		t.Fatal("invalid edit affected draft", got, e)
	}
}
func TestConcurrentAllocationsReuseOnlyOneIdentity(t *testing.T) {
	c, n := draftredis.Client(t)
	s := NewDraftStore(c, n)
	ctx := t.Context()
	o := drafts.ForPrincipal(access.Principal{SubjectID: records.NewID()})
	var wg sync.WaitGroup
	ids := make(chan string, 10)
	for range 10 {
		wg.Go(func() {
			a, e := s.Allocate(ctx, o, "Deal", "one")
			if e != nil {
				t.Error(e)
				return
			}
			ids <- a.ID
		})
	}
	wg.Wait()
	close(ids)
	var want string
	for id := range ids {
		if want == "" {
			want = id
		}
		if id != want {
			t.Fatal("duplicate id", id, want)
		}
	}
}
