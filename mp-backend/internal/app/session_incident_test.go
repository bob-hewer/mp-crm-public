package app

import (
	"context"
	"crypto/rand"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/api/web"
	"mpcrm/internal/config"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
	"mpcrm/internal/redis"
)

func TestSessionIncidentAcrossRestart(t *testing.T) {
	if os.Getenv("MPCRM_TEST_SESSION_STORAGE") != "1" {
		t.Skip("requires isolated PostgreSQL and Redis")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 28*time.Second)
	defer cancel()
	cfg, err := config.Load("")
	if err != nil {
		t.Fatal(err)
	}
	// Never alter the installation's table in this test, even with an explicit opt-in.
	pg := cfg.Postgres
	u := url.URL{Scheme: "postgres", Host: net.JoinHostPort(pg.Host, strconv.Itoa(pg.Port)), Path: "/" + pg.Database, User: url.User(pg.User)}
	connCfg, err := pgx.ParseConfig(u.String())
	if err != nil {
		t.Fatal(err)
	}
	connCfg.Password = pg.Password
	sql, err := pgx.ConnectConfig(ctx, connCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer sql.Close(ctx)
	schema := "mpcrm_incident_" + strings.ToLower(rand.Text())
	name := pgx.Identifier{schema}.Sanitize()
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := sql.Exec(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("CREATE SCHEMA " + name)
	defer func() {
		if _, err := sql.Exec(context.Background(), "DROP SCHEMA "+name+" CASCADE"); err != nil {
			t.Error(err)
		}
	}()
	exec("SET search_path TO " + name)
	t.Setenv("PGOPTIONS", "-c search_path="+schema)
	cfg.HTTPAddress = "127.0.0.1:0"
	dir := t.TempDir()
	cacheID := rand.Text()
	var stop func()
	defer func() {
		if stop != nil {
			stop()
		}
	}()
	start := func() (*iam.SessionManager, string) {
		t.Helper()
		db, err := postgres.Open(ctx, pg)
		if err != nil {
			t.Fatal(err)
		}
		cache, err := redis.Open(ctx, cfg.Redis)
		if err != nil {
			db.Close()
			t.Fatal(err)
		}
		mgr, end := openSessions(ctx, db, cache, cfg, dir, cacheID)
		srv, err := openHTTP(cfg, mgr, web.Providers{}, recordAPI{})
		if err != nil {
			end()
			cache.Close()
			db.Close()
			t.Fatal(err)
		}
		stop = func() {
			p, done := context.WithTimeout(context.Background(), 3*time.Second)
			defer done()
			srv.Shutdown(p)
			end()
			cache.Close()
			db.Close()
		}
		return mgr, "http://" + srv.Addr().String() + "/api/web/iam/session"
	}
	wait := func(condition func() bool) {
		t.Helper()
		for !condition() {
			select {
			case <-ctx.Done():
				t.Fatal("timed out waiting for session recovery")
			case <-time.After(20 * time.Millisecond):
			}
		}
	}
	status := func(addr string) int {
		t.Helper()
		r, err := http.NewRequestWithContext(ctx, "GET", addr, nil)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	cfg.SessionSlidingExpiration = false
	mgr, addr := start()
	grant, err := mgr.Issue(ctx, "before-loss", "", "")
	if err != nil {
		t.Fatal(err)
	}
	// A committed change by a different connection must reach an idle, warm cache.
	external, err := mgr.Issue(ctx, "external-revoke", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = mgr.AuthenticateSession(ctx, external.Token); err != nil {
		t.Fatal(err)
	}
	exec("UPDATE " + name + ".mpcrm_web_sessions SET revoked_at=now() WHERE subject_id='external-revoke'")
	wait(func() bool {
		_, err := mgr.AuthenticateSession(ctx, external.Token)
		return errors.Is(err, iam.ErrInvalidCredential)
	})
	// Preserve the real rows and original OID for the simulated restoration.
	exec("ALTER TABLE " + name + ".mpcrm_web_sessions RENAME TO held_for_restore")
	wait(func() bool {
		_, err := os.Stat(filepath.Join(dir, "recovery-required"))
		return err == nil && !mgr.Ready()
	})
	if status(addr) != 503 {
		t.Fatal("cache-only client did not receive 503")
	}
	stop()
	stop = nil
	mgr, addr = start()
	if mgr.Ready() || status(addr) != 503 {
		t.Fatal("restart allowed authentication before restore")
	}
	var missing bool
	if err := sql.QueryRow(ctx, "SELECT to_regclass($1) IS NULL", schema+".mpcrm_web_sessions").Scan(&missing); err != nil || !missing {
		t.Fatal("lost table was silently recreated", err)
	}
	exec("ALTER TABLE " + name + ".held_for_restore RENAME TO mpcrm_web_sessions")
	wait(mgr.Ready)
	if _, err := mgr.AuthenticateSession(ctx, grant.Token); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("restored credential became usable", err)
	}
	if status(addr) != 401 {
		t.Fatal("web IAM did not recover")
	}
	var revoked int
	if err := sql.QueryRow(ctx, "SELECT count(*) FROM "+name+".mpcrm_web_sessions WHERE subject_id='before-loss' AND revoked_at IS NOT NULL").Scan(&revoked); err != nil || revoked != 1 {
		t.Fatal("restored history not preserved", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "recovery-required")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("unexpected recovery marker", err)
	}
}
