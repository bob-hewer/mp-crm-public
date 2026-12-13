package redis

import (
	"context"
	"crypto/rand"
	"errors"
	"testing"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/testutil/draftredis"
)

func TestClearCacheRequiresRedisClient(t *testing.T) {
	s := &Service{}
	if _, err := s.ClearCache(t.Context(), "installation"); !errors.Is(err, ErrUnavailable) {
		t.Fatal(err)
	}
}

func TestClearCacheOnlyRemovesRestorableInstallationKeys(t *testing.T) {
	client, namespace := draftredis.Client(t)
	ctx := t.Context()
	s := &Service{sessionClient: client}
	other := namespace + "-other"

	// Leave a draft and its allocation receipt in this installation.
	store := s.NewDraftStore(namespace)
	owner := drafts.ForPrincipal(access.Principal{SubjectID: records.NewID()})
	draft, err := store.Allocate(ctx, owner, "Invoice", "receipt")
	if err != nil {
		t.Fatal(err)
	}

	// All generations of this installation are disposable. Old keys without
	// an installation identifier must instead expire at their original TTL.
	session := iam.SessionRecord{Digest: rand.Text(), ExpiresAt: time.Now().Add(time.Hour)}
	var otherSession string
	for _, name := range []string{namespace, namespace, other} {
		cache := s.NewSessionCache(name)
		if err := cache.Put(ctx, session); err != nil {
			t.Fatal(err)
		}
		defer cache.Delete(ctx, session.Digest)
		if name == other {
			otherSession = cache.prefix + session.Digest
		}
	}
	legacy := "mpcrm:web:sessions:" + rand.Text() + ":" + session.Digest
	if err := client.Set(ctx, legacy, "legacy", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	defer client.Del(ctx, legacy)

	// Exceed a SCAN page, with many generations of the same preference.
	prefs := s.NewPreferenceCache(namespace)
	keys := make([]preferences.CacheKey, 600)
	values := make([][]byte, len(keys))
	names := make([]string, len(keys))
	for i := range keys {
		keys[i] = preferences.CacheKey{Section: preferences.Theme, Revision: int64(i + 1)}
		values[i] = []byte("{}")
		names[i] = prefs.key(keys[i])
	}
	defer client.Del(ctx, names...)
	if err := prefs.Store(ctx, keys, values); err != nil {
		t.Fatal(err)
	}
	otherPrefs := s.NewPreferenceCache(other)
	if err := otherPrefs.Store(ctx, keys[:1], values[:1]); err != nil {
		t.Fatal(err)
	}
	defer client.Del(ctx, otherPrefs.key(keys[0]))

	if _, err := s.ClearCache(ctx, ""); !errors.Is(err, ErrUnavailable) {
		t.Fatal("empty namespace", err)
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := s.ClearCache(canceled, namespace); !errors.Is(err, context.Canceled) {
		t.Fatal("canceled", err)
	}
	if got, err := s.ClearCache(ctx, namespace+"*"); err != nil || got != (CacheClearResult{}) {
		t.Fatal("wildcard namespace", got, err)
	}
	want := CacheClearResult{Sessions: 2, Preferences: int64(len(keys))}
	if got, err := s.ClearCache(ctx, namespace); err != nil || got != want {
		t.Fatal("clear", got, err)
	}
	if got, err := s.ClearCache(ctx, namespace); err != nil || got != (CacheClearResult{}) {
		t.Fatal("repeat", got, err)
	}
	if n, err := client.Exists(ctx, names...).Result(); err != nil || n != 0 {
		t.Fatal("preferences survived", n, err)
	}
	if n, err := client.Exists(ctx, legacy, otherSession, otherPrefs.key(keys[0])).Result(); err != nil || n != 3 {
		t.Fatal("other keys removed", n, err)
	}
	if got, err := store.Get(ctx, owner, records.Ref{Object: "Invoice", ID: draft.ID}); err != nil || got.ID != draft.ID {
		t.Fatal("draft lost", err)
	}
	if got, err := store.Allocate(ctx, owner, "Invoice", "receipt"); err != nil || got.ID != draft.ID {
		t.Fatal("draft allocation receipt lost", err)
	}
}
