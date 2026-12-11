package redis

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"time"

	goredis "github.com/redis/go-redis/v9"

	"mpcrm/internal/iam"
)

type SessionCache struct {
	client *goredis.Client
	prefix string
}

// NewSessionCache isolates startup recovery from keys left by an earlier daemon.
// Those keys retain their original Redis expiry and need no scan or flush.
func (s *Service) NewSessionCache() *SessionCache {
	return &SessionCache{client: s.sessionClient, prefix: "mpcrm:web:sessions:" + rand.Text() + ":"}
}

func (cache *SessionCache) Put(ctx context.Context, r iam.SessionRecord) error {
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
	return cache.client.Del(ctx, cache.prefix+digest).Err()
}
