package postgres

import (
	"errors"
	"sync"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
)

func TestConcurrentUpdatesKeepOneVersionAndRespectFieldAccess(t *testing.T) {
	ctx := t.Context()
	repo, api, admin := upsertFixture(t, "all", "read", "update")
	const original, replacement = "+12025550129", "+12025550130"
	row := fCreate(t, repo, admin, "Lead", map[string]any{"name": "old", "restricted": original})
	type attempt struct {
		actor  access.Principal
		values map[string]any
		saved  records.Row
		err    error
	}
	attempts := []*attempt{
		{actor: api, values: map[string]any{"name": "integration"}},
		{actor: admin, values: map[string]any{"name": "admin", "restricted": replacement}},
	}

	var ready, done sync.WaitGroup
	ready.Add(len(attempts))
	start := make(chan struct{})
	for _, a := range attempts {
		done.Go(func() {
			ready.Done()
			<-start
			a.saved, a.err = repo.Update(ctx, a.actor, "Lead", row.ID, records.Change{Version: row.Version, Values: a.values})
		})
	}
	ready.Wait()
	close(start)
	done.Wait()

	winner, stale := attempts[0], attempts[1]
	if winner.err != nil {
		winner, stale = stale, winner
	}
	if winner.err != nil || !errors.Is(stale.err, records.ErrVersionConflict) {
		t.Fatalf("expected one commit and one version conflict, got %v and %v", winner.err, stale.err)
	}
	if winner.saved.ID != row.ID || winner.saved.Version != row.Version+1 || winner.saved.Values["name"] != winner.values["name"] {
		t.Fatal("wrong winner response", winner.saved)
	}
	if _, exposed := attempts[0].saved.Values["restricted"]; exposed {
		t.Fatal("restricted value returned to the integration")
	}
	// The losing edit must leave no trace, even if it touched an extra field.
	want := original
	if winner.actor.SubjectID == admin.SubjectID {
		want = replacement
		if winner.saved.Values["restricted"] != replacement {
			t.Fatal("missing administrative edit", winner.saved)
		}
	}
	stored, err := repo.Get(ctx, admin, "Lead", row.ID)
	if err != nil || stored.Version != row.Version+1 || stored.Values["name"] != winner.values["name"] || stored.Values["restricted"] != want {
		t.Fatal("incorrect persisted result", stored, err)
	}
	visible, err := repo.Get(ctx, api, "Lead", row.ID)
	if err != nil || visible.Version != stored.Version || visible.Values["name"] != stored.Values["name"] {
		t.Fatal("wrong integration view", visible, err)
	}
	if _, exposed := visible.Values["restricted"]; exposed {
		t.Fatal("restricted value visible after concurrent update")
	}
}

func TestResolveUpsertConflictKeepsOriginalAndRejectsStaleWrite(t *testing.T) {
	ctx := t.Context()
	repo, actor, admin := upsertFixture(t, "all", "read", "create", "update")
	type vals = map[string]any
	const obj = "Lead"
	a := fCreate(t, repo, admin, obj, vals{"name": "old", "email": "a@example.test"})
	b := fCreate(t, repo, admin, obj, vals{"name": "other", "source": "CRM", "external": 2})
	pending, err := repo.Upsert(ctx, actor, obj, vals{"name": "new", "email": "a@example.test", "source": "CRM", "external": 2})
	if err != nil || !records.ValidID(pending.ConflictID) {
		t.Fatal(pending, err)
	}
	if _, err := repo.ListConflicts(ctx, actor, obj, false, 50, 0); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	list := func(resolved bool, want int) []records.UpsertConflict {
		t.Helper()
		rows, err := repo.ListConflicts(ctx, admin, obj, resolved, 50, 0)
		if err != nil || rows == nil || len(rows) != want {
			t.Fatal(rows, err)
		}
		return rows
	}
	item := list(false, 1)[0]
	if item.ID != pending.ConflictID || item.ActorID != actor.SubjectID || item.Reason != records.MultipleMatches || item.CreatedAt.IsZero() || item.Values["name"] != "new" || item.TargetID != "" || item.ResolvedAt != nil {
		t.Fatal(item)
	}
	target := records.VersionedID{ID: a.ID, Version: a.Version}
	if _, err := repo.ResolveConflict(ctx, actor, obj, item.ID, target, vals{"name": "new"}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := repo.ResolveConflict(ctx, admin, obj, item.ID, target, item.Values); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
	target.Version++
	if _, err := repo.ResolveConflict(ctx, admin, obj, item.ID, target, vals{"name": "new"}); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
	list(false, 1)
	target.Version--
	result, err := repo.ResolveConflict(ctx, admin, obj, item.ID, target, vals{"name": "new"})
	if err != nil || result.ID != a.ID || result.Values["name"] != "new" || result.Version != a.Version+1 {
		t.Fatal(result, err)
	}
	if _, err := repo.ResolveConflict(ctx, admin, obj, item.ID, records.VersionedID{ID: b.ID, Version: b.Version}, vals{"name": "oops"}); !errors.Is(err, records.ErrConflict) {
		t.Fatal(err)
	}
	list(false, 0)
	done := list(true, 1)[0]
	if done.ID != item.ID || done.TargetID != a.ID || done.ResolvedAt == nil || done.Values["source"] != "CRM" {
		t.Fatal(done)
	}
	pending, err = repo.Upsert(ctx, actor, obj, vals{"email": "a@example.test", "source": "CRM", "external": 2})
	if err != nil || pending.ConflictID == "" {
		t.Fatal(pending, err)
	}
	kept, err := repo.ResolveConflict(ctx, admin, obj, pending.ConflictID, records.VersionedID{ID: b.ID, Version: b.Version}, vals{})
	if err != nil || kept.ID != b.ID || kept.Version != b.Version {
		t.Fatal(kept, err)
	}
	list(false, 0)
	list(true, 2)
	if other, err := repo.Get(ctx, admin, obj, b.ID); err != nil || other.Version != b.Version {
		t.Fatal(other, err)
	}
}
