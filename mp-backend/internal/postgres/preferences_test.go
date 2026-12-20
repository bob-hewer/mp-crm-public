package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/iam"
	"mpcrm/internal/redis"
	"mpcrm/internal/testutil/draftredis"
)

func TestPreferenceConcurrencyAndFormat(t *testing.T) {
	ctx := t.Context()
	_, pool, p := recordFixture(t, nil)
	accounts := (&Service{sessionPool: pool}).Accounts()
	const section = preferences.Theme
	store := func(rev, base int64) error {
		_, err := accounts.SavePersonal(ctx, p, section, base, preferences.Personal{Revision: rev, Values: preferences.Values{"mode": json.RawMessage(`"dark"`)}})
		return err
	}
	race := func(rev, base int64) {
		t.Helper()
		ch := make(chan error, 2)
		for range 2 {
			go func() { ch <- store(rev, base) }()
		}
		var success, conflict int
		for range 2 {
			switch err := <-ch; {
			case err == nil:
				success++
			case errors.Is(err, preferences.ErrConflict):
				conflict++
			default:
				t.Fatal(err)
			}
		}
		if success != 1 || conflict != 1 {
			t.Fatal(success, conflict)
		}
	}
	race(0, 0)
	race(1, 0)
	change := func(rev, format int64) preferences.Snapshot {
		t.Helper()
		view, err := accounts.SaveDefaults(ctx, p, section, preferences.Defaults{FormatVersion: format, Revision: rev, Values: preferences.Values{}})
		if err != nil || view.Defaults.FormatVersion != format {
			t.Fatal(view, err)
		}
		return view
	}
	if v := change(0, preferences.MaxRevision); v.Personal.Revision != 0 || len(v.Personal.Values) != 0 {
		t.Fatal(v)
	}
	if err := store(2, 0); !errors.Is(err, preferences.ErrConflict) {
		t.Fatal(err)
	}
	if v := change(1, 1); v.Personal.Revision != 2 || string(v.Personal.Values["mode"]) != `"dark"` {
		t.Fatal(v)
	}
	change(2, 2)
	race(0, 3)
	if v := change(3, 1); v.Personal.Revision != 0 || len(v.Personal.Values) != 0 {
		t.Fatal(v)
	}
	if _, err := accounts.ReadPreferences(ctx, iam.Principal{SubjectID: p.SubjectID, KeyID: "key"}, section); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal(err)
	}
}

func TestPreferenceCacheUsesLiveRevisionsAndGrants(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, nil)
	client, namespace := draftredis.Client(t)
	t.Cleanup(func() {
		keys, err := client.Keys(context.Background(), "mpcrm:preferences:v1:{"+namespace+"}:*").Result()
		if err == nil && len(keys) > 0 {
			err = client.Del(context.Background(), keys...).Err()
		}
		if err != nil {
			t.Error(err)
		}
	})
	cache := redis.NewPreferenceCache(client, namespace)
	cfg := pool.Config()
	counter := new(countRecordQueries)
	cfg.ConnConfig.Tracer = counter
	traced, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer traced.Close()
	db := (&Service{sessionPool: pool}).Accounts()
	reader := (&Service{sessionPool: traced}).Accounts().WithPreferenceCache(cache)
	const section = preferences.Theme
	check := func(shared, own, wantSQL int64, admin bool) {
		t.Helper()
		counter.n.Store(0)
		view, err := reader.ReadPreferences(ctx, p, section)
		if err != nil || view.Defaults.Revision != shared || view.Personal.Revision != own || view.CanManage != admin || counter.n.Load() != wantSQL {
			t.Fatal(view, err, counter.n.Load(), wantSQL)
		}
		if own > 0 && string(view.Personal.Values["mode"]) != `"dark"` {
			t.Fatal(view)
		}
	}
	check(0, 0, 2, true)
	check(0, 0, 1, true)
	if _, err := db.SavePersonal(ctx, p, section, 0, preferences.Personal{Values: preferences.Values{"mode": json.RawMessage(`"dark"`)}}); err != nil {
		t.Fatal(err)
	}
	check(0, 1, 2, true)
	check(0, 1, 1, true)
	defaults := preferences.Defaults{FormatVersion: 1, Values: preferences.Values{"mode": json.RawMessage(`"light"`)}}
	if _, err := db.SaveDefaults(ctx, p, section, defaults); err != nil {
		t.Fatal(err)
	}
	check(1, 1, 2, true)
	check(1, 1, 1, true)
	keys, err := client.Keys(ctx, "mpcrm:preferences:v1:{"+namespace+"}:*").Result()
	if err != nil || len(keys) != 3 {
		t.Fatal(keys, err)
	}
	for _, key := range keys {
		if err := client.Set(ctx, key, `{"mode":"poison"}`, 0).Err(); err != nil {
			t.Fatal(err)
		}
	}
	check(1, 1, 2, true)
	check(1, 1, 1, true)
	if _, err := pool.Exec(ctx, "DELETE FROM "+administrators+" WHERE user_id=$1", p.SubjectID); err != nil {
		t.Fatal(err)
	}
	check(1, 1, 1, false)
	workspace := reader.WithCatalog(repo.snapshot)
	for _, want := range []int64{2, 1} {
		counter.n.Store(0)
		if view, err := workspace.ReadPreferences(ctx, p, preferences.Workspace); err != nil || view.CanManage || counter.n.Load() != want {
			t.Fatal("workspace needs extra grant queries", view, err, counter.n.Load())
		}
	}
	defaults.Revision = 1
	if _, err := reader.SaveDefaults(ctx, p, section, defaults); !errors.Is(err, access.ErrForbidden) {
		t.Fatal(err)
	}
	reader = reader.WithPreferenceCache(redis.NewPreferenceCache(nil, namespace))
	check(1, 1, 2, false)
}

func TestUpgradeLegacyCardOpeningOnce(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, nil)
	service := &Service{sessionPool: pool}
	accounts := service.Accounts()
	before, err := accounts.SaveDefaults(ctx, p, preferences.Workspace, preferences.Defaults{
		FormatVersion: 1, Values: preferences.Values{
			"recordOpening.Task":  json.RawMessage(`{"table":{"view":"dialog"},"relation":{"view":"panel"}}`),
			"recordOpening.User":  json.RawMessage(`{"direct":{"view":"expanded"}}`),
			"recordOpening.Order": json.RawMessage(`{"search":{"view":"dialog"}}`),
			"recordViews.Order":   json.RawMessage(`{"tabs":{"table":{}}}`),
			"cardWidth":           json.RawMessage(`640`),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, "ALTER TABLE "+accountRegistration+" DROP COLUMN IF EXISTS card_opening_migrated"); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err = service.PublishCatalog(ctx, repo.snapshot(), false); err != nil {
			t.Fatal(err)
		}
		view, err := accounts.ReadPreferences(ctx, p, preferences.Workspace)
		values := view.Defaults.Values
		if err != nil || view.Defaults.Revision != before.Defaults.Revision+1 || len(values) != 2 ||
			string(values["recordViews.Order"]) != `{"tabs":{"table":{}}}` || string(values["cardWidth"]) != "640" {
			t.Fatal("unexpected migrated workspace", view.Defaults, err)
		}
		if err = service.VerifyCatalog(ctx, repo.snapshot()); err != nil {
			t.Fatal("read-only verification after migration", err)
		}
	}
}
