package redis

import (
	"context"
	"errors"
	"net/url"
	"strconv"
	"sync"
	"time"

	goredis "github.com/redis/go-redis/v9"

	"mpcrm/internal/core/metadata"
)

// A handle belongs to one publisher. Keep only its live key for eviction.
// Revision-specific keys prevent a delayed writer replacing a newer payload.
type CatalogCache struct {
	client   goredis.UniversalClient
	prefix   string
	mu       sync.Mutex
	previous string
}

func catalogCachePrefix(namespace string) string {
	return "mpcrm:catalogs:{" + url.QueryEscape(namespace) + "}:"
}

func (s *Service) NewCatalogCache(namespace string) *CatalogCache {
	if namespace == "" || s == nil || s.sessionClient == nil {
		return &CatalogCache{}
	}
	return &CatalogCache{
		client: s.sessionClient, prefix: catalogCachePrefix(namespace) + "v" + strconv.Itoa(metadata.CompiledFormat) + ":",
	}
}

func (c *CatalogCache) Load(ctx context.Context, revision, hash string) ([]byte, error) {
	if c == nil || c.client == nil {
		return nil, ErrUnavailable
	}
	key := c.prefix + revision + ":" + hash
	raw, err := c.client.Get(ctx, key).Bytes()
	if errors.Is(err, goredis.Nil) {
		return nil, nil
	}
	if err == nil {
		c.mu.Lock()
		c.previous = key
		c.mu.Unlock()
	}
	return raw, err
}

func (c *CatalogCache) Store(ctx context.Context, revision, hash string, raw []byte) error {
	if c == nil || c.client == nil {
		return ErrUnavailable
	}
	key := c.prefix + revision + ":" + hash
	c.mu.Lock()
	defer c.mu.Unlock()
	// Expire abandoned entries too, e.g. after switching installation settings
	// or losing the connection between a database commit and this write.
	_, err := c.client.TxPipelined(ctx, func(pipe goredis.Pipeliner) error {
		pipe.Set(ctx, key, raw, time.Hour)
		if c.previous != "" && c.previous != key {
			pipe.Unlink(ctx, c.previous)
		}
		return nil
	})
	if err == nil {
		c.previous = key
	}
	return err
}
