package redis

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/url"
	"time"

	goredis "github.com/redis/go-redis/v9"

	"mpcrm/internal/iam"
)

type SessionCache struct {
	client *goredis.Client
	prefix string
}

func sessionCachePrefix(namespace string) string {
	return "mpcrm:web:sessions:v1:{" + url.QueryEscape(namespace) + "}:"
}

// NewSessionCache keeps startup recovery independent of earlier generations.
// The installation prefix permits an explicit sweep across those generations.
// Legacy keys without installation ownership keep their original expiry.
func (s *Service) NewSessionCache(namespace string) *SessionCache {
	if s == nil || namespace == "" {
		return &SessionCache{}
	}
	return &SessionCache{client: s.sessionClient, prefix: sessionCachePrefix(namespace) + rand.Text() + ":"}
}

func (cache *SessionCache) Put(ctx context.Context, r iam.SessionRecord) error {
	if cache == nil || cache.client == nil {
		return ErrUnavailable
	}
	if r.Digest == "" || r.ExpiresAt.IsZero() {
		return errors.New("session cache requires a digest and an expiration time")
	}
	body, err := json.Marshal(r)
	if err != nil {
		return err
	}
	// Use the deadline already committed to PostgreSQL, including on restoration.
	return cache.client.SetArgs(ctx, cache.prefix+r.Digest, body, goredis.SetArgs{ExpireAt: r.ExpiresAt}).Err()
}

func (cache *SessionCache) Get(ctx context.Context, digest string) (iam.SessionRecord, error) {
	if cache == nil || cache.client == nil {
		return iam.SessionRecord{}, ErrUnavailable
	}
	body, err := cache.client.Get(ctx, cache.prefix+digest).Bytes()
	if errors.Is(err, goredis.Nil) {
		return iam.SessionRecord{}, iam.ErrInvalidCredential
	}
	if err != nil {
		return iam.SessionRecord{}, err
	}
	var r iam.SessionRecord
	if json.Unmarshal(body, &r) != nil || r.Digest != digest || r.Digest == "" || r.ExpiresAt.IsZero() {
		return iam.SessionRecord{}, errors.New("invalid cached session record")
	}
	if !time.Now().Before(r.ExpiresAt) {
		return iam.SessionRecord{}, iam.ErrInvalidCredential
	}
	return r, nil
}

func (cache *SessionCache) Delete(ctx context.Context, digest string) error {
	if cache == nil || cache.client == nil {
		return ErrUnavailable
	}
	return cache.client.Del(ctx, cache.prefix+digest).Err()
}
