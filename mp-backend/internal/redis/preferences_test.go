package redis

import (
	"context"
	"crypto/sha256"
	"errors"
	"reflect"
	"testing"
	"time"

	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
	"mpcrm/internal/testutil/draftredis"
)

func TestPreferenceCacheInvalidBatchAndMissingConfiguration(t *testing.T) {
	ctx := t.Context()
	keys := []preferences.CacheKey{{Section: preferences.Theme, Revision: 1}}
	cache := (&Service{}).NewPreferenceCache("test")
	if err := cache.Store(ctx, keys, nil); !errors.Is(err, preferences.ErrInvalid) {
		t.Fatal(err)
	}
	if _, err := cache.Load(ctx, keys); !errors.Is(err, ErrUnavailable) {
		t.Fatal(err)
	}
	if err := cache.Store(ctx, keys, [][]byte{[]byte("{}")}); !errors.Is(err, ErrUnavailable) {
		t.Fatal(err)
	}
	if err := cache.Store(ctx, nil, nil); err != nil {
		t.Fatal(err)
	}
	if got, err := cache.Load(ctx, nil); err != nil || len(got) != 0 {
		t.Fatal(got, err)
	}
}

func TestPreferenceCacheLayersAndExpiry(t *testing.T) {
	ctx := t.Context()
	client, namespace := draftredis.Client(t)
	cache := (&Service{sessionClient: client}).NewPreferenceCache(namespace)
	defaults := []byte(`{"color":"blue"}`)
	personal := []byte(`{"color":"red"}`)
	global := preferences.CacheKey{Section: preferences.Theme, Revision: 7, Digest: sha256.Sum256(defaults)}
	user := preferences.CacheKey{Section: preferences.Theme, SubjectID: records.NewID(), Revision: 7, Digest: sha256.Sum256(personal)}
	keys := []preferences.CacheKey{global, user}
	defer func() {
		if err := client.Del(ctx, cache.key(global), cache.key(user)).Err(); err != nil {
			t.Error(err)
		}
	}()
	started := time.Now()
	if err := cache.Store(ctx, keys, [][]byte{defaults, personal}); err != nil {
		t.Fatal(err)
	}
	for _, k := range keys {
		ttl, err := client.PTTL(ctx, cache.key(k)).Result()
		if err != nil || ttl < 15*time.Minute-time.Since(started)-time.Second || ttl > 15*time.Minute {
			t.Fatal(ttl, err)
		}
	}
	// Change only one component per key. A repeated key must also retain
	// its own position in the MGET result.
	otherUser, otherSection, older, otherDigest, otherLayer := user, user, user, user, user
	otherUser.SubjectID = records.NewID()
	otherSection.Section = "layout"
	older.Revision--
	otherDigest.Digest[31] ^= 1
	otherLayer.SubjectID = ""
	reopened := NewPreferenceCache(client, namespace)
	got, err := reopened.Load(ctx, []preferences.CacheKey{user, otherUser, global, otherSection, older, otherDigest, otherLayer, user})
	want := [][]byte{personal, nil, defaults, nil, nil, nil, nil, personal}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatal(got, err)
	}
	if got, err := NewPreferenceCache(client, namespace+"-other").Load(ctx, keys); err != nil || !reflect.DeepEqual(got, [][]byte{nil, nil}) {
		t.Fatal(got, err)
	}
	if _, err := NewPreferenceCache(client, "").Load(ctx, keys); !errors.Is(err, ErrUnavailable) {
		t.Fatal(err)
	}

	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := cache.Load(canceled, keys); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if err := cache.Store(canceled, keys, [][]byte{defaults, personal}); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}
