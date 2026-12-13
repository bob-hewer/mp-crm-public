package app

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"testing"
	"time"

	"mpcrm/internal/config"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
	"mpcrm/internal/redis"
)

// Use disposable databases. Reopening both driver clients and warming a new
// Redis generation exercises the same restoration path the daemon takes.
func TestSessionsSurviveServerRestart(t *testing.T) {
	if os.Getenv("MPCRM_TEST_SESSION_STORAGE") != "1" {
		t.Skip("requires isolated PostgreSQL and Redis")
	}
	cfg, err := config.Load("")
	if err != nil {
		t.Fatal(err)
	}
	cfg.SessionTTL, cfg.SessionSlidingExpiration = 24*time.Hour, true
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	dir := t.TempDir()
	cacheID := rand.Text()
	open := func() (*iam.SessionManager, func()) {
		t.Helper()
		db, err := postgres.Open(ctx, cfg.Postgres)
		if err != nil {
			t.Fatal(err)
		}
		cache, err := redis.Open(ctx, cfg.Redis)
		if err != nil {
			db.Close()
			t.Fatal(err)
		}
		closeStores := func() { cache.Close(); db.Close() }
		sessions, stop := openSessions(ctx, db, cache, cfg, dir, cacheID)
		return sessions, func() { stop(); closeStores() }
	}
	subject := "integration-" + rand.Text()
	manager, closeStores := open()
	first, err := manager.Issue(ctx, subject, "127.0.0.1", "first browser")
	if err != nil {
		closeStores()
		t.Fatal(err)
	}
	second, err := manager.Issue(ctx, subject, "127.0.0.1", "second browser")
	if err == nil {
		err = manager.Logout(ctx, second.Token)
	}
	closeStores()
	if err != nil {
		t.Fatal(err)
	}
	// New defaults must not change this session's saved policy.
	cfg.SessionTTL, cfg.SessionSlidingExpiration = time.Minute, false
	restored, closeStores := open()
	defer closeStores()
	session, err := restored.AuthenticateSession(ctx, first.Token)
	if err != nil || session.Principal.SubjectID != subject || session.CSRFToken != first.CSRFToken {
		t.Fatal("valid session did not survive restart", err)
	}
	if _, err := restored.AuthenticateSession(ctx, second.Token); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("revoked session survived restart", err)
	}
	if err := restored.Logout(ctx, first.Token); err != nil {
		t.Fatal(err)
	}
}
