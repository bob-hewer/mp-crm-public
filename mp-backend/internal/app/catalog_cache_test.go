package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net"
	"strconv"
	"sync"
	"testing"

	"mpcrm/internal/config"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/postgres"
	"mpcrm/internal/redis"
	"mpcrm/internal/testutil/draftredis"
	testmetadata "mpcrm/internal/testutil/metadata"
)

func TestPublishedCatalogCache(t *testing.T) {
	ctx := t.Context()
	conn := testmetadata.Database(t).Config().ConnConfig
	db, err := postgres.Open(ctx, config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	client, namespace := draftredis.Client(t)
	host, port, err := net.SplitHostPort(client.Options().Addr)
	if err != nil {
		t.Fatal(err)
	}
	n, err := strconv.Atoi(port)
	if err != nil {
		t.Fatal(err)
	}
	cache, err := redis.Open(ctx, config.RedisConfig{Host: host, Port: n, Password: client.Options().Password})
	if err != nil {
		t.Fatal(err)
	}
	defer cache.Close()
	defer cache.ClearCache(ctx, namespace)
	backend := cache.NewCatalogCache(namespace)
	root, state := t.TempDir(), t.TempDir()
	publisher := func() *publication.Service {
		s := databaseCatalogService(root, state, db)
		s.UseCache(cache.NewCatalogCache(namespace))
		return s
	}
	first := publisher()
	if err := first.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	previous, err := first.Snapshot().CompiledBytes()
	if err != nil {
		t.Fatal(err)
	}
	accepted, err := first.Submit(ctx, first.Snapshot().Digest(), map[string]json.RawMessage{
		"Invoice": json.RawMessage(`{"settings":{"allowCreateManual":false}}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	layers, err := db.CatalogLayers(ctx)
	if err != nil {
		t.Fatal(err)
	}
	check := func() {
		t.Helper()
		raw, err := backend.Load(ctx, accepted, layers.CompiledHash)
		if err != nil || len(raw) == 0 || fmt.Sprintf("%x", sha256.Sum256(raw)) != layers.CompiledHash || bytes.Equal(raw, previous) {
			t.Fatal("missing or stale compiled catalog", err)
		}
	}
	check()
	if err := backend.Store(ctx, accepted, layers.CompiledHash, previous); err != nil {
		t.Fatal(err)
	}
	restart := publisher()
	if err := restart.LoadAccepted(ctx); err != nil {
		t.Fatal(err)
	}
	if restart.Snapshot().Digest() != accepted || string(restart.Snapshot().Definitions().Objects["Invoice"].Settings["allowCreateManual"]) != "false" {
		t.Fatal("stale cache changed effective definitions")
	}
	check()

	if n, err := cache.ClearCache(ctx, namespace); err != nil || n.Catalogs != 1 {
		t.Fatal("failed to clear current catalog", n, err)
	}
	var group sync.WaitGroup
	for range 3 {
		group.Go(func() {
			cold := publisher()
			if err := cold.LoadAccepted(ctx); err != nil {
				t.Error(err)
			} else if cold.Snapshot().Digest() != accepted {
				t.Error("concurrent reader installed an obsolete revision")
			}
		})
	}
	group.Wait()
	check()

	// Count refills at the boundary without substituting the Redis backend.
	warm := publisher()
	writes := &catalogWrites{CatalogCache: backend}
	warm.UseCache(writes)
	if err := warm.LoadAccepted(ctx); err != nil || warm.Snapshot().Digest() != accepted || writes.count != 0 {
		t.Fatal("warm startup failed to reuse the compiled catalog", err, writes.count)
	}
	if _, err := warm.Submit(ctx, accepted, map[string]json.RawMessage{
		"Broken": json.RawMessage(`{"fields":{"x":{"type":"unknown"}}}`),
	}); err == nil || writes.count != 0 {
		t.Fatal("an invalid publication reached Redis")
	}
	check()
}

type catalogWrites struct {
	publication.CatalogCache
	count int
}

func (c *catalogWrites) Store(ctx context.Context, revision, hash string, raw []byte) error {
	c.count++
	return c.CatalogCache.Store(ctx, revision, hash, raw)
}
