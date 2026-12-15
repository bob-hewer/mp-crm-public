package redis

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"testing"
	"time"

	"mpcrm/internal/config"
	"mpcrm/internal/iam"
)

func TestFreshSessionCacheStartsANewGeneration(t *testing.T) {
	s := &Service{}
	if s.NewSessionCache("installation").prefix == s.NewSessionCache("installation").prefix {
		t.Fatal("two cache generations share a namespace")
	}
}

func TestSessionCacheRoundTrip(t *testing.T) {
	if os.Getenv("MPCRM_TEST_SESSION_STORAGE") != "1" {
		t.Skip("set MPCRM_TEST_SESSION_STORAGE=1 to use a disposable Redis instance")
	}
	cfg, err := config.Load("")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	service, err := Open(ctx, cfg.Redis)
	if err != nil {
		t.Fatal(err)
	}
	defer service.Close()
	cache := service.NewSessionCache("installation")
	now := time.Now().UTC().Truncate(time.Millisecond)
	record := iam.SessionRecord{Digest: fmt.Sprintf("%x", sha256.Sum256([]byte(rand.Text()))), SubjectID: "session-user", CSRFToken: "csrf",
		Lifetime: time.Hour + 123*time.Nanosecond, Sliding: true, CreatedAt: now, LastSeenAt: now, ExpiresAt: now.Add(time.Hour), IP: "127.0.0.1", UserAgent: "integration test"}
	if err := cache.Put(ctx, record); err != nil {
		t.Fatal(err)
	}
	defer cache.Delete(ctx, record.Digest)
	got, err := cache.Get(ctx, record.Digest)
	if err != nil || got != record {
		t.Fatalf("session round-trip failed: %v", err)
	}
	if _, err := service.NewSessionCache("installation").Get(ctx, record.Digest); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatalf("old cache visible to new generation: %v", err)
	}
	record.LastSeenAt = now.Add(time.Minute)
	if err := cache.Put(ctx, record); err != nil {
		t.Fatal(err)
	}
	key := cache.prefix + record.Digest
	deadline, err := service.sessionClient.PExpireTime(ctx, key).Result()
	if err != nil || deadline.Milliseconds() != record.ExpiresAt.UnixMilli() {
		t.Fatalf("absolute expiry changed: %v", err)
	}
	// An unrelated record under this digest is a corrupt cache entry, not a hit.
	if err := service.sessionClient.Set(ctx, key, `{"Digest":"mismatch"}`, time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	if _, err := cache.Get(ctx, record.Digest); err == nil || errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatalf("corrupt cached value: %v", err)
	}
	if err := cache.Delete(ctx, record.Digest); err != nil {
		t.Fatal(err)
	}
	if _, err := cache.Get(ctx, record.Digest); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatalf("deleted session lookup: %v", err)
	}
	record.ExpiresAt = now.Add(-time.Second)
	if err := cache.Put(ctx, record); err != nil {
		t.Fatal(err)
	}
	if _, err := cache.Get(ctx, record.Digest); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatalf("expired session lookup: %v", err)
	}
}
