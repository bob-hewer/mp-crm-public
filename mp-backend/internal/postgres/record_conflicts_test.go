package postgres

import (
	"errors"
	"testing"

	"mpcrm/internal/core/records"
)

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
		if err != nil || len(rows) != want {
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
