package postgres

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/config"
	"mpcrm/internal/iam"
)

func isolatedSessionDatabase(t *testing.T) (context.Context, *Service) {
	t.Helper()
	if os.Getenv("MPCRM_TEST_SESSION_STORAGE") != "1" {
		t.Skip("set MPCRM_TEST_SESSION_STORAGE=1 to use a disposable PostgreSQL database")
	}
	cfg, err := config.Load("")
	if err != nil {
		t.Fatal(err)
	}
	schema := "mpcrm_test_sessions_" + strings.ToLower(rand.Text())
	t.Setenv("PGOPTIONS", "-c search_path="+schema)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	t.Cleanup(cancel)
	service, err := Open(ctx, cfg.Postgres)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { service.Close() })
	name := pgx.Identifier{schema}.Sanitize()
	if _, err := service.sessionPool.Exec(ctx, "CREATE SCHEMA "+name); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := service.sessionPool.Exec(cleanup, "DROP SCHEMA "+name+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	var actualSchema string
	if err := service.sessionPool.QueryRow(ctx, "SELECT current_schema()").Scan(&actualSchema); err != nil || actualSchema != schema {
		t.Fatalf("refusing to test outside the isolated schema: %v", err)
	}
	return ctx, service
}

func TestSessionRepositoryRoundTrip(t *testing.T) {
	ctx, service := isolatedSessionDatabase(t)
	repo := service.SessionRepository()
	if err := repo.Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Microsecond)
	record := iam.SessionRecord{
		Digest: fmt.Sprintf("%x", sha256.Sum256([]byte("first"))), SubjectID: "one-user", CSRFToken: "csrf",
		Lifetime: time.Hour + 123*time.Nanosecond, Sliding: false,
		CreatedAt: now, LastSeenAt: now, ExpiresAt: now.Add(time.Hour), IP: "::1", UserAgent: "integration test",
	}
	if err := repo.Create(ctx, record); err != nil {
		t.Fatal(err)
	}
	if err := repo.Create(ctx, record); err == nil {
		t.Fatal("duplicate digest overwrote history")
	}
	second := record
	second.Sliding = true
	second.Digest = fmt.Sprintf("%x", sha256.Sum256([]byte("second")))
	if err := repo.Create(ctx, second); err != nil {
		t.Fatalf("multiple sessions per subject: %v", err)
	}
	expired := record
	expired.Digest = fmt.Sprintf("%x", sha256.Sum256([]byte("expired")))
	expired.CreatedAt = now.Add(-2 * time.Hour)
	expired.LastSeenAt = expired.CreatedAt
	expired.ExpiresAt = now.Add(-time.Hour)
	if err := repo.Create(ctx, expired); err != nil {
		t.Fatal(err)
	}

	// Reopening on a populated schema preserves every row.
	repo = service.SessionRepository()
	if err := repo.Prepare(ctx, false); err != nil {
		t.Fatal(err)
	}
	if err := repo.Touch(ctx, record.Digest, now.Add(time.Minute), now.Add(2*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := repo.Touch(ctx, record.Digest, now, record.ExpiresAt); err != nil {
		t.Fatal(err)
	}
	got, err := repo.Find(ctx, record.Digest)
	if err != nil || got.Digest != record.Digest || got.SubjectID != record.SubjectID || got.CSRFToken != record.CSRFToken ||
		got.IP != record.IP || got.UserAgent != record.UserAgent || got.Sliding != record.Sliding || got.Lifetime != record.Lifetime || !got.CreatedAt.Equal(record.CreatedAt) ||
		!got.ExpiresAt.Equal(record.ExpiresAt) || !got.LastSeenAt.Equal(now.Add(time.Minute)) {
		t.Fatalf("record round-trip or monotonic touch failed: %v", err)
	}

	if err := repo.Touch(ctx, second.Digest, now.Add(time.Minute), now.Add(time.Hour+time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := repo.Touch(ctx, second.Digest, now, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	renewed, err := repo.Find(ctx, second.Digest)
	if err != nil || !renewed.Sliding || renewed.Lifetime != second.Lifetime || !renewed.ExpiresAt.Equal(now.Add(time.Hour+time.Minute)) || !renewed.LastSeenAt.Equal(now.Add(time.Minute)) {
		t.Fatalf("sliding deadline or precision lost: %v", err)
	}

	if err := repo.Revoke(ctx, second.Digest); err != nil {
		t.Fatal(err)
	}
	if err := repo.Revoke(ctx, second.Digest); err != nil {
		t.Fatal(err)
	}
	for _, digest := range []string{second.Digest, expired.Digest, "unknown"} {
		if _, err := repo.Find(ctx, digest); !errors.Is(err, iam.ErrInvalidCredential) {
			t.Fatalf("inactive session lookup: %v", err)
		}
		if err := repo.Touch(ctx, digest, now, now.Add(24*time.Hour)); !errors.Is(err, iam.ErrInvalidCredential) {
			t.Fatalf("inactive session touch: %v", err)
		}
	}
	var active []string
	if err := repo.Active(ctx, func(row iam.SessionRecord) error { active = append(active, row.Digest); return nil }); err != nil {
		t.Fatal(err)
	}
	if len(active) != 1 || active[0] != record.Digest {
		t.Fatal("unexpected active set")
	}
	stopped := errors.New("stop iteration")
	if err := repo.Active(ctx, func(iam.SessionRecord) error { return stopped }); !errors.Is(err, stopped) {
		t.Fatalf("visitor error: %v", err)
	}
	// Start Touch while the record is still live but the row is locked. Its
	// eligibility must be checked after acquiring the lock, not when it queued.
	blocked := record
	blocked.CreatedAt = time.Now().UTC()
	blocked.LastSeenAt = blocked.CreatedAt
	blocked.ExpiresAt = blocked.CreatedAt.Add(500 * time.Millisecond)
	blocked.Digest = fmt.Sprintf("%x", sha256.Sum256([]byte("locked")))
	blocked.Sliding = true
	if err := repo.Create(ctx, blocked); err != nil {
		t.Fatal(err)
	}
	tx, err := service.sessionPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, "SELECT digest FROM mpcrm_web_sessions WHERE digest = $1 FOR UPDATE", blocked.Digest); err != nil {
		t.Fatal(err)
	}
	pending := make(chan error, 1)
	go func() { pending <- repo.Touch(ctx, blocked.Digest, time.Now(), now.Add(time.Hour)) }()
	time.Sleep(time.Until(blocked.ExpiresAt) + 10*time.Millisecond)
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-pending; !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatalf("delayed touch revived an expired session: %v", err)
	}

	var history int
	if err := service.sessionPool.QueryRow(ctx, "SELECT count(*) FROM mpcrm_web_sessions").Scan(&history); err != nil || history != 4 {
		t.Fatalf("history count %d: %v", history, err)
	}
}
