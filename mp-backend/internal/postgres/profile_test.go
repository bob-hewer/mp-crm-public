package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestProfileMutationRefreshesUserReferences(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(`{"fields":{"assignee":{"type":"relation"},"person":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{assignee.name}"}}}},"relations":{"assignee":{"targets":["User"]}}}`)}})
	row := fCreate(t, repo, p, "Proposal", map[string]any{"name": "Sample", "assigneeId": p.SubjectID})
	view, err := repo.Profile(ctx, p)
	if err != nil || view.SubjectID != p.SubjectID || view.Name != row.Values["person"] || view.Version == 0 {
		t.Fatal(view, err, row.Values)
	}
	for _, bad := range []iam.Principal{{}, {SubjectID: iam.SystemUserID}, {SubjectID: p.SubjectID, KeyID: "key"}} {
		if _, err := repo.Profile(ctx, bad); !errors.Is(err, iam.ErrInvalidCredential) {
			t.Error("wrong principal", err)
		}
	}
	change := iam.ProfileChange{Version: view.Version, Name: "  Иван Петров  "}
	updated, err := repo.UpdateProfile(ctx, p, change)
	if err != nil || updated.Version != view.Version+1 || updated.Name != "Иван Петров" || updated.Login != view.Login {
		t.Fatal(updated, err)
	}
	if _, err := repo.UpdateProfile(ctx, p, change); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("stale profile write", err)
	}
	same, err := repo.UpdateProfile(ctx, p, iam.ProfileChange{Version: updated.Version, Name: updated.Name})
	if err != nil || same != updated {
		t.Fatal(same, err)
	}
	fresh, err := repo.Get(ctx, p, "Proposal", row.ID)
	if err != nil || fresh.Values["person"] != updated.Name || fresh.Version != row.Version+1 {
		t.Fatal(fresh, err)
	}
	var oldName, newName string
	err = pool.QueryRow(ctx, `SELECT values_before->'columns'->>'name',values_after->'columns'->>'name' FROM `+recordChanges+` WHERE record_id=$1 AND actor_id=$1 AND version=$2`, p.SubjectID, updated.Version).Scan(&oldName, &newName)
	if err != nil || oldName != view.Name || newName != updated.Name {
		t.Fatal("missing profile event", oldName, newName, err)
	}
	// Two edits based on the same User revision cannot silently replace one
	// another, including after a SERIALIZABLE retry.
	results := make(chan error, 2)
	for _, name := range []string{"First author", "Second author"} {
		go func() {
			_, err := repo.UpdateProfile(ctx, p, iam.ProfileChange{Version: updated.Version, Name: name})
			results <- err
		}()
	}
	ok, conflicts := 0, 0
	for range 2 {
		err := <-results
		if err == nil {
			ok++
		} else if errors.Is(err, records.ErrVersionConflict) {
			conflicts++
		} else {
			t.Fatal(err)
		}
	}
	if ok != 1 || conflicts != 1 {
		t.Fatal(ok, conflicts)
	}
	if _, err := pool.Exec(ctx, "UPDATE "+accountCredentials+" SET blocked_at=now() WHERE user_id=$1", p.SubjectID); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Profile(ctx, p); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("blocked profile", err)
	}
	if _, err := repo.UpdateProfile(ctx, p, change); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("blocked profile write", err)
	}

}
