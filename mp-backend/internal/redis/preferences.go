package redis

import (
	"context"
	"encoding/hex"
	"net/url"
	"strconv"
	"time"

	goredis "github.com/redis/go-redis/v9"

	"mpcrm/internal/core/preferences"
)

const preferenceTTL = 15 * time.Minute

type PreferenceCache struct {
	client goredis.UniversalClient
	prefix string
}

var _ preferences.Cache = (*PreferenceCache)(nil)

func (s *Service) NewPreferenceCache(namespace string) *PreferenceCache {
	if s == nil || s.sessionClient == nil {
		return &PreferenceCache{}
	}
	return NewPreferenceCache(s.sessionClient, namespace)
}

func NewPreferenceCache(c goredis.UniversalClient, namespace string) *PreferenceCache {
	if namespace == "" || c == nil {
		return &PreferenceCache{}
	}
	// The installation hash tag keeps defaults and personal values in the
	// same Redis slot, so a single MGET can fetch both layers.
	return &PreferenceCache{client: c, prefix: preferenceCachePrefix(namespace)}
}

func preferenceCachePrefix(namespace string) string {
	return "mpcrm:preferences:v1:{" + url.QueryEscape(namespace) + "}:"
}

func (c *PreferenceCache) key(k preferences.CacheKey) string {
	return c.prefix + url.QueryEscape(string(k.Section)) + ":" + url.QueryEscape(k.SubjectID) + ":" +
		strconv.FormatInt(k.Revision, 10) + ":" + hex.EncodeToString(k.Digest[:])
}

func (c *PreferenceCache) Load(ctx context.Context, keys []preferences.CacheKey) ([][]byte, error) {
	if len(keys) == 0 {
		return [][]byte{}, nil
	}
	if c == nil || c.client == nil {
		return nil, ErrUnavailable
	}
	names := make([]string, len(keys))
	for i, k := range keys {
		names[i] = c.key(k)
	}
	values, err := c.client.MGet(ctx, names...).Result()
	if err != nil {
		return nil, err
	}
	if len(values) != len(keys) {
		return nil, ErrUnavailable
	}
	out := make([][]byte, len(keys))
	for i, v := range values {
		if v == nil {
			continue
		}
		raw, ok := v.(string)
		if !ok {
			return nil, ErrUnavailable
		}
		out[i] = []byte(raw)
	}
	return out, nil
}

func (c *PreferenceCache) Store(ctx context.Context, keys []preferences.CacheKey, values [][]byte) error {
	if len(keys) != len(values) {
		return preferences.ErrInvalid
	}
	if len(keys) == 0 {
		return nil
	}
	if c == nil || c.client == nil {
		return ErrUnavailable
	}
	// Every value expires independently. A partial write is safe because
	// each key includes the committed revision and payload digest.
	_, err := c.client.Pipelined(ctx, func(pipe goredis.Pipeliner) error {
		for i, k := range keys {
			pipe.Set(ctx, c.key(k), values[i], preferenceTTL)
		}
		return nil
	})
	return err
}
