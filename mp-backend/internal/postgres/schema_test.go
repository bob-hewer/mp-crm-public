package postgres

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"mpcrm/internal/iam"
)

func TestSessionSchemaErrorClassification(t *testing.T) {
	for _, code := range []string{"42P01", "42703", "42804", "XX001"} {
		if !errors.Is(sessionStoreError(&pgconn.PgError{Code: code}), iam.ErrSessionIntegrity) {
			t.Fatalf("missed schema error %s", code)
		}
	}
	for _, err := range []error{context.DeadlineExceeded, &pgconn.PgError{Code: "08006"}, &pgconn.PgError{Code: "23505"}} {
		if errors.Is(sessionStoreError(err), iam.ErrSessionIntegrity) {
			t.Fatal("unrelated error classified as schema damage")
		}
	}
}

func TestSessionSchemaGuard(t *testing.T) {
	ctx, service := isolatedSessionDatabase(t)
	repo := service.SessionRepository()
	exec := func(sql string) {
		t.Helper()
		if _, err := service.sessionPool.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	damaged := func(err error) {
		t.Helper()
		if !errors.Is(err, iam.ErrSessionIntegrity) || errors.Is(err, iam.ErrSessionDataLoss) {
			t.Fatalf("expected repairable session integrity error, got %v", err)
		}
	}
	loss := func(err error) {
		t.Helper()
		if !errors.Is(err, iam.ErrSessionDataLoss) || !errors.Is(err, iam.ErrSessionIntegrity) {
			t.Fatalf("expected confirmed session data/schema loss, got %v", err)
		}
	}

	if err := repo.Prepare(ctx, false); !errors.Is(err, iam.ErrSessionIntegrity) {
		t.Fatal("missing table initialized without consent", err)
	}
	// Simulate the original on-disk schema written before identity guards.
	exec("CREATE TABLE mpcrm_web_sessions " + sessionTableColumns)
	if err := repo.Prepare(ctx, false); err != nil {
		t.Fatal(err)
	}
	id, err := repo.Identity(ctx)
	if err != nil || id == "" {
		t.Fatal("missing identity", err)
	}
	repo = service.SessionRepository()
	repo.ExpectIdentity(id)
	if err := repo.Check(ctx); err != nil {
		t.Fatal(err)
	}
	exec("ALTER TABLE mpcrm_web_sessions DISABLE TRIGGER mpcrm_session_rows")
	damaged(repo.Check(ctx))
	if err := repo.Repair(ctx); err != nil {
		t.Fatal(err)
	}
	if err := repo.Check(ctx); err != nil {
		t.Fatal(err)
	}
	exec("DROP INDEX mpcrm_web_sessions_by_subject")
	damaged(repo.Check(ctx))
	if err := repo.Repair(ctx); err != nil {
		t.Fatal(err)
	}
	exec("CREATE OR REPLACE FUNCTION mpcrm_notify_session_change() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'")
	damaged(repo.Check(ctx))
	if err := repo.Repair(ctx); err != nil {
		t.Fatal(err)
	}
	exec("ALTER TABLE mpcrm_web_sessions ALTER COLUMN csrf_token DROP NOT NULL")
	loss(repo.Check(ctx))
	loss(repo.Repair(ctx))
	exec("ALTER TABLE mpcrm_web_sessions ALTER COLUMN csrf_token SET NOT NULL")
	if err := repo.Check(ctx); err != nil {
		t.Fatal(err)
	}
	exec("ALTER TABLE mpcrm_web_sessions RENAME TO original_sessions")
	exec("CREATE TABLE mpcrm_web_sessions (LIKE original_sessions INCLUDING ALL)")
	loss(repo.Check(ctx))
	loss(repo.Repair(ctx))
	loss(repo.Prepare(ctx, true))
	exec("DROP TABLE mpcrm_web_sessions")
	loss(repo.Check(ctx))
	_, err = repo.Find(ctx, "absent")
	loss(err)
	exec("ALTER TABLE original_sessions RENAME TO mpcrm_web_sessions")
	if err := repo.Check(ctx); err != nil {
		t.Fatal(err)
	}
	exec("INSERT INTO mpcrm_web_sessions (digest,subject_id,csrf_token,created_at,last_seen_at,expires_at,lifetime_ns,sliding,ip,user_agent) VALUES (repeat('7',64),'owner','csrf',now(),now(),now()+interval '1 hour',1,false,'','')")
	repo.ExpectIdentity("wrong")
	loss(repo.Check(ctx))
	loss(repo.Repair(ctx))
	loss(repo.RevokeAll(ctx))
	repo.ExpectIdentity(id)
	var count int
	if err := service.sessionPool.QueryRow(ctx, "SELECT count(*) FROM mpcrm_web_sessions WHERE revoked_at IS NULL").Scan(&count); err != nil || count != 1 {
		t.Fatalf("unbound repository changed session history: %d %v", count, err)
	}
	if err := repo.RevokeAll(ctx); err != nil {
		t.Fatal(err)
	}
	if err := service.sessionPool.QueryRow(ctx, "SELECT count(*) FROM mpcrm_web_sessions WHERE revoked_at IS NOT NULL").Scan(&count); err != nil || count != 1 {
		t.Fatalf("restore did not revoke sessions: %d %v", count, err)
	}
	exec("DROP TABLE mpcrm_session_guard")
	loss(repo.Check(ctx))
	loss(repo.Repair(ctx))
}

func TestSessionChangeNotifications(t *testing.T) {
	ctx, s := isolatedSessionDatabase(t)
	repo := s.SessionRepository()
	if err := repo.Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}
	listener, err := s.sessionPool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { listener.Hijack().Close(ctx) }() // dedicated LISTEN connection
	if _, err := listener.Exec(ctx, "LISTEN mpcrm_session_changes"); err != nil {
		t.Fatal(err)
	}
	const first = "1111111111111111111111111111111111111111111111111111111111111111"
	const second = "2222222222222222222222222222222222222222222222222222222222222222"
	got := func(want ...string) {
		t.Helper()
		for _, expected := range want {
			wait, cancel := context.WithTimeout(ctx, 2*time.Second)
			n, err := listener.Conn().WaitForNotification(wait)
			cancel()
			if err != nil || n.Channel != "mpcrm_session_changes" || n.Payload != expected {
				t.Fatalf("unexpected notification %v (%v)", n, err)
			}
		}
	}
	tx, err := s.sessionPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	const insert = "INSERT INTO mpcrm_web_sessions (digest,subject_id,csrf_token,created_at,last_seen_at,expires_at,lifetime_ns,sliding,ip,user_agent) VALUES ($1,'user','secret',now(),now(),now()+interval '1 hour',1,true,'','')"
	if _, err := tx.Exec(ctx, insert, second); err != nil {
		t.Fatal(err)
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := s.sessionPool.Exec(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(insert, first)
	got(first)
	exec("UPDATE mpcrm_web_sessions SET digest=$1 WHERE digest=$2", second, first)
	got(first, second)
	exec("DELETE FROM mpcrm_web_sessions WHERE digest=$1", second)
	got(second)
	exec("TRUNCATE mpcrm_web_sessions")
	got("*")
}

func TestAbsentSessionTableInPopulatedSchemaCannotBootstrap(t *testing.T) {
	ctx, svc := isolatedSessionDatabase(t)
	if _, err := svc.sessionPool.Exec(ctx, "CREATE TABLE existing_business_data (id integer)"); err != nil {
		t.Fatal(err)
	}
	if err := svc.SessionRepository().Prepare(ctx, true); !errors.Is(err, iam.ErrSessionDataLoss) {
		t.Fatalf("missing table in established schema: %v", err)
	}
	var untouched bool
	if err := svc.sessionPool.QueryRow(ctx, "SELECT to_regclass('mpcrm_web_sessions') IS NULL").Scan(&untouched); err != nil || !untouched {
		t.Fatal("created a blank table during recovery", err)
	}
}
