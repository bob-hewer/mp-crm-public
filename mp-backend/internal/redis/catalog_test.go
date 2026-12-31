package redis

import (
	"fmt"
	"testing"

	"mpcrm/internal/testutil/draftredis"
)

func TestCatalogCacheIsolationAndRetention(t *testing.T) {
	ctx := t.Context()
	client, namespace := draftredis.Client(t)
	service := &Service{sessionClient: client}
	cache := service.NewCatalogCache(namespace)
	other := service.NewCatalogCache(namespace + "-other")
	defer service.ClearCache(ctx, namespace)
	defer service.ClearCache(ctx, namespace+"-other")
	if err := other.Store(ctx, "same", "hash", []byte("foreign")); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 25; i++ {
		rev := fmt.Sprintf("revision-%d", i)
		if err := cache.Store(ctx, rev, "hash", []byte(rev)); err != nil {
			t.Fatal(err)
		}
	}
	if err := cache.Store(ctx, "same", "hash", []byte("current")); err != nil {
		t.Fatal(err)
	}
	if data, err := cache.Load(ctx, "same", "hash"); err != nil || string(data) != "current" {
		t.Fatal("wrong catalog", err)
	}
	if data, err := cache.Load(ctx, "same", "older"); err != nil || data != nil {
		t.Fatal("wrong fingerprint", err)
	}
	if data, err := cache.Load(ctx, "revision-24", "hash"); err != nil || data != nil {
		t.Fatal("expired revision retained", err)
	}
	counts, err := service.ClearCache(ctx, namespace)
	if err != nil || counts.Catalogs != 1 {
		t.Fatal("unbounded revision retention", counts, err)
	}
	if data, err := other.Load(ctx, "same", "hash"); err != nil || string(data) != "foreign" {
		t.Fatal("other installation affected", err)
	}
}
