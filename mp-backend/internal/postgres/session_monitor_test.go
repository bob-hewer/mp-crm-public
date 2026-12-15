package postgres

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/iam"

	"strings"
	"testing"
)

func TestSessionNotificationPayload(t *testing.T) {
	digest := strings.Repeat("0123456789abcdef", 4)
	for _, tc := range []struct {
		value string
		valid bool
	}{
		{"*", true}, {digest, true}, {"", false}, {" *", false}, {digest + "0", false},
		{digest[1:], false}, {strings.ToUpper(digest), false}, {strings.Repeat("x", 64), false},
		{"{\"subjectId\":\"admin\"}", false},
	} {
		if got := validSessionHint(tc.value); got != tc.valid {
			t.Errorf("validSessionHint(%q) = %v", tc.value, got)
		}
	}
}

// Pause publication until the test releases the snapshot. An invalidation must
// still be delivered when loading a large snapshot takes appreciable time.
type monitorTarget struct {
	hints     chan string
	faults    chan error
	snapshots chan chan struct{}
	suspended atomic.Bool
}

func (p *monitorTarget) Ready() bool           { return !p.suspended.Load() }
func (p *monitorTarget) Suspend()              { p.suspended.Store(true) }
func (p *monitorTarget) Fault(err error)       { p.faults <- err }
func (p *monitorTarget) Invalidate(key string) { p.hints <- key }
func (p *monitorTarget) Reconcile(ctx context.Context) error {
	gate := make(chan struct{})
	select {
	case p.snapshots <- gate:
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case <-gate:
		p.suspended.Store(false)
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func monitorEvent[T any](t *testing.T, events <-chan T) T {
	t.Helper()
	select {
	case event := <-events:
		return event
	case <-time.After(4 * time.Second):
		t.Fatal("timed out waiting for session monitor")
	}
	var zero T
	return zero
}

func TestSessionMonitorRecovery(t *testing.T) {
	ctx, svc := isolatedSessionDatabase(t)
	cfg := svc.sessionPool.Config()
	cfg.MaxConns = 1
	name := "mpcrm_monitor_test_" + rand.Text()
	cfg.ConnConfig.RuntimeParams["application_name"] = name
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	repo := (&Service{sessionPool: pool}).SessionRepository()
	if err := repo.Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}

	target := &monitorTarget{hints: make(chan string, 256), faults: make(chan error, 16), snapshots: make(chan chan struct{}, 1)}
	m := NewSessionMonitor(repo, target)
	m.healthInterval = 100 * time.Millisecond
	monitorCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { defer close(done); m.Run(monitorCtx) }()
	defer func() { cancel(); monitorEvent(t, done) }()
	first := monitorEvent(t, target.snapshots)
	select {
	case <-m.InitialAttempt():
		t.Fatal("startup completed before reconciliation")
	default:
	}

	// Start at committed LISTEN, while Reconcile is deliberately blocked.
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte(name)))
	rolledBack := fmt.Sprintf("%x", sha256.Sum256([]byte(name+"rollback")))
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, "SELECT pg_notify($1,$2)", sessionChannel, rolledBack); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatal(err)
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("SELECT pg_notify($1,$2)", sessionChannel, "untrusted-not-a-digest")
	exec("INSERT INTO mpcrm_web_sessions (digest,subject_id,csrf_token,created_at,last_seen_at,expires_at,lifetime_ns,sliding,ip,user_agent) VALUES ($1,'user','csrf',now(),now(),now()+interval '1 hour',1,true,'','')", digest)
	awaitDigest := func() {
		t.Helper()
		for {
			hint := monitorEvent(t, target.hints)
			switch hint {
			case rolledBack, "untrusted-not-a-digest":
				t.Fatalf("invalid or uncommitted notification was delivered")
			case digest:
				return
			}
		}
	}
	awaitDigest()
	close(first)
	monitorEvent(t, m.InitialAttempt())
	exec("UPDATE mpcrm_web_sessions SET revoked_at=now() WHERE digest=$1", digest)
	awaitDigest()

	// The WHERE predicates select only our dedicated connection. Queries run
	// through a one-slot pool, so it remains usable while LISTEN is active.
	var killed bool
	if err := pool.QueryRow(ctx, "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name=$1 AND pid<>pg_backend_pid() AND datname=current_database()", name).Scan(&killed); err != nil || !killed {
		t.Fatal("could not disconnect isolated listener", err)
	}
	recovery := monitorEvent(t, target.snapshots)
	if !target.suspended.Load() {
		t.Fatal("monitor trusted cache during reconnect")
	}
	close(recovery)
	exec("DELETE FROM mpcrm_web_sessions WHERE digest=$1", digest)
	awaitDigest()

	// No session request or table notification is needed to notice damage.
	exec("ALTER TABLE mpcrm_web_sessions DISABLE TRIGGER mpcrm_session_rows")
	if err := monitorEvent(t, target.faults); !errors.Is(err, iam.ErrSessionIntegrity) {
		t.Fatal("unexpected integrity diagnostic")
	}
	repaired := monitorEvent(t, target.snapshots)
	if !target.suspended.Load() {
		t.Fatal("damaged schema didn't suspend sessions")
	}
	if err := repo.Check(ctx); err != nil {
		t.Fatalf("monitor published snapshot before repairing schema: %v", err)
	}
	close(repaired)
	// A request may have detected a database error just before an operator
	// repaired its cause. Passing a schema check alone cannot resume this index.
	deadline := time.Now().Add(time.Second)
	for !target.Ready() && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if !target.Ready() {
		t.Fatal("repair did not finish reconciliation")
	}
	target.Suspend()
	afterRequestFault := monitorEvent(t, target.snapshots)
	close(afterRequestFault)
}
