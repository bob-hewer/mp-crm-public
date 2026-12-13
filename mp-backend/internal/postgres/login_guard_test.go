package postgres

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/iam"
)

func TestLoginIPStagesAndManualReset(t *testing.T) {
	ctx := t.Context()
	_, pool, admin := recordFixture(t, nil)
	repo := (&Service{sessionPool: pool}).Accounts()
	addr := netip.MustParseAddr("192.0.2.31")
	other := netip.MustParseAddr("2001:db8::32")
	denied := func(subject, hash string) (bool, error) { return false, nil }
	attempt := func(addr netip.Addr, login string, want error) {
		t.Helper()
		_, err := repo.AttemptLogin(ctx, addr, login, denied)
		if !errors.Is(err, want) {
			t.Fatalf("login %s at %s: %v, want %v", login, addr, err, want)
		}
	}
	allow := func(addr netip.Addr) {
		t.Helper()
		user, err := repo.AttemptLogin(ctx, addr, "recordadmin", func(id, hash string) (bool, error) { return id == admin.SubjectID && hash != "", nil })
		if err != nil || user != admin.SubjectID {
			t.Fatal("valid login", user, err)
		}
	}
	// Use different unknown logins so the separate account limit never fires.
	for i := range 99 {
		attempt(addr, fmt.Sprintf("nosuchuser%d", i), iam.ErrInvalidCredential)
	}
	allow(addr)
	for i := range 99 {
		attempt(addr, fmt.Sprintf("nosuchuser%d", i), iam.ErrInvalidCredential)
	}
	attempt(addr, "unregistered", iam.ErrLoginThrottled)
	state := func() (int, int, time.Time) {
		t.Helper()
		var stage, failures int
		var until time.Time
		if e := pool.QueryRow(ctx, `SELECT stage,failures,blocked_until FROM mpcrm_iam.login_ip_attempts WHERE address=$1`, addr.String()).Scan(&stage, &failures, &until); e != nil {
			t.Fatal(e)
		}
		return stage, failures, until
	}
	stage, failures, until := state()
	if stage != 1 || time.Until(until) < 59*time.Minute || time.Until(until) > time.Hour+time.Minute {
		t.Fatal("hour ban", stage, until)
	}
	_, err := repo.AttemptLogin(ctx, addr, "recordadmin", func(string, string) (bool, error) { t.Fatal("blocked IP checked a password"); return false, nil })
	if !errors.Is(err, iam.ErrLoginThrottled) || !errors.Is(repo.LoginIPAllowed(ctx, addr), iam.ErrLoginThrottled) {
		t.Fatal(err)
	}
	if s, n, end := state(); s != stage || n != failures || !end.Equal(until) {
		t.Fatal("rejected request changed ban")
	}
	expire := func() {
		t.Helper()
		if _, e := pool.Exec(ctx, `UPDATE mpcrm_iam.login_ip_attempts SET blocked_until=clock_timestamp()-interval '1 second' WHERE address=$1`, addr.String()); e != nil {
			t.Fatal(e)
		}
	}
	expire()
	attempt(addr, "anotherlogin", iam.ErrInvalidCredential)
	allow(addr) // Success breaks only this run; stage one survives.
	for i := range 4 {
		attempt(addr, fmt.Sprintf("stageonelogin%d", i), iam.ErrInvalidCredential)
	}
	attempt(addr, "stageonelast", iam.ErrLoginThrottled)
	stage, _, until = state()
	if stage != 2 || time.Until(until) < 23*time.Hour+59*time.Minute || time.Until(until) > 24*time.Hour+time.Minute {
		t.Fatal("day ban", stage, until)
	}
	expire()
	for i := range 4 {
		attempt(addr, fmt.Sprintf("stagetwologin%d", i), iam.ErrInvalidCredential)
	}
	attempt(addr, "stagetwolast", iam.ErrLoginThrottled)
	repo = (&Service{sessionPool: pool}).Accounts()
	var notice *iam.LoginRejection
	if err := repo.LoginIPAllowed(ctx, addr); !errors.Is(err, iam.ErrLoginThrottled) || !errors.As(err, &notice) || !notice.RequiresManualReset || notice.RetryAfterSeconds != 0 {
		t.Fatal("lifetime ban lost")
	}
	attempt(other, "stillpending", iam.ErrInvalidCredential)
	if err = repo.ResetLoginIP(ctx, iam.Principal{SubjectID: admin.SubjectID, KeyID: "key"}, addr); !errors.Is(err, iam.ErrLoginResetForbidden) {
		t.Fatal(err)
	}
	if err = repo.ResetLoginIP(ctx, iam.Principal{SubjectID: iam.SystemUserID}, addr); !errors.Is(err, iam.ErrLoginResetForbidden) {
		t.Fatal(err)
	}
	if err = repo.ResetLoginIP(ctx, admin, netip.MustParseAddr("::ffff:192.0.2.31")); err != nil {
		t.Fatal(err)
	}
	if err = repo.LoginIPAllowed(ctx, addr); err != nil {
		t.Fatal(err)
	}
	for i := range 7 {
		attempt(addr, fmt.Sprintf("newseries%d", i), iam.ErrInvalidCredential)
	}
	if err = repo.ResetLoginIPAsOperator(ctx, addr); err != nil {
		t.Fatal(err)
	}
	if err = repo.ResetLoginIPAsOperator(ctx, addr); err != nil {
		t.Fatal(err)
	}
	var count int
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_iam.login_ip_attempts WHERE address=$1 AND failures=1`, other.String()).Scan(&count); err != nil || count != 1 {
		t.Fatal("other address changed", count, err)
	}
	var adminResets, operatorResets int
	if err = pool.QueryRow(ctx, `SELECT count(*),count(*) FILTER(WHERE actor=$2 AND previous_stage=3),
 count(*) FILTER(WHERE actor IS NULL AND previous_stage=0 AND previous_failures=7)
 FROM mpcrm_iam.login_ip_resets WHERE address=$1 AND reset_at IS NOT NULL`, addr.String(), admin.SubjectID).Scan(&count, &adminResets, &operatorResets); err != nil || count != 2 || adminResets != 1 || operatorResets != 1 {
		t.Fatal("IP audit", adminResets, operatorResets, err)
	}
}

func TestLoginNameCooldownAndAtomicAdmission(t *testing.T) {
	ctx := t.Context()
	_, pool, admin := recordFixture(t, nil)
	repo := (&Service{sessionPool: pool}).Accounts()
	addr := func(i int) netip.Addr { return netip.AddrFrom4([4]byte{198, 51, 100, byte(i)}) }
	bad := func(string, string) (bool, error) { return false, nil }
	for _, name := range []string{"recordadmin", "nonexistent"} {
		for i := range 10 {
			_, err := repo.AttemptLogin(ctx, addr(i+1), name, bad)
			want := iam.ErrInvalidCredential
			if i == 9 {
				want = iam.ErrLoginThrottled
			}
			if !errors.Is(err, want) {
				t.Fatal(i, name, err)
			}
			var notice *iam.LoginRejection
			has := errors.As(err, &notice)
			switch {
			case i < 4:
				if has {
					t.Fatal("early notice", i)
				}
			case i < 9:
				if !has || notice.RemainingAttempts != 9-i {
					t.Fatal("incorrect countdown", i, name)
				}
			default:
				if !has || notice.RetryAfterSeconds != 600 {
					t.Fatal("missing lock duration", name)
				}
			}
		}
		if _, err := repo.AttemptLogin(ctx, addr(21), name, func(string, string) (bool, error) { t.Fatal("blocked login executed verifier"); return false, nil }); !errors.Is(err, iam.ErrLoginThrottled) {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `UPDATE mpcrm_iam.login_name_attempts SET blocked_until=clock_timestamp()-interval '1 second' WHERE blocked_until IS NOT NULL`); err != nil {
		t.Fatal(err)
	}
	ip := addr(30)
	start, done := make(chan struct{}), make(chan struct{})
	result := make(chan error, 1)
	go func() {
		id, e := repo.AttemptLogin(ctx, ip, "recordadmin", func(id, hash string) (bool, error) {
			close(start)
			select {
			case <-done:
			case <-ctx.Done():
				return false, ctx.Err()
			}
			return id == admin.SubjectID && hash != "", nil
		})
		if e == nil && id != admin.SubjectID {
			e = errors.New("wrong successful identity")
		}
		result <- e
	}()
	defer func() {
		select {
		case <-done:
		default:
			close(done)
		}
	}()
	select {
	case <-start:
	case err := <-result:
		t.Fatal(err)
	case <-time.After(4 * time.Second):
		t.Fatal("first login never reached verifier")
	}
	for _, p := range []struct {
		ip   netip.Addr
		name string
	}{{ip, "unrelated"}, {addr(31), "recordadmin"}} {
		deadline, cancel := context.WithTimeout(ctx, time.Second)
		_, err := repo.AttemptLogin(deadline, p.ip, p.name, func(string, string) (bool, error) {
			t.Fatal("concurrent verifier on locked subject")
			return false, nil
		})
		cancel()
		if !errors.Is(err, iam.ErrLoginThrottled) {
			t.Fatal("expected fast admission denial", err)
		}
	}
	close(done)
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	// Errors checking storage or hashing must not be recorded as bad credentials.
	transient := errors.New("verify failed")
	if _, err := repo.AttemptLogin(ctx, ip, "recordadmin", func(string, string) (bool, error) { return false, transient }); !errors.Is(err, transient) {
		t.Fatal(err)
	}
	var count int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_iam.login_ip_attempts WHERE address=$1`, ip.String()).Scan(&count); err != nil || count != 0 {
		t.Fatal("storage failure advanced streak", count, err)
	}
	// Once verification has established an ordinary password failure, closing the
	// HTTP request must not roll back that attempt.
	request, cancel := context.WithCancel(ctx)
	_, _ = repo.AttemptLogin(request, ip, "", func(id, hash string) (bool, error) {
		cancel()
		if id != "" || hash != "" {
			t.Fatal("invalid login looked up account")
		}
		return false, nil
	})
	if err := pool.QueryRow(ctx, `SELECT failures FROM mpcrm_iam.login_ip_attempts WHERE address=$1`, ip.String()).Scan(&count); err != nil || count != 1 {
		t.Fatal("lost verified failure on disconnect", count, err)
	}
}

func TestLoginGuardUpgradesPublishedInstallAndDetectsReplacedTables(t *testing.T) {
	_, pool, _ := recordFixture(t, nil)
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `ALTER TABLE mpcrm_iam.registration DROP COLUMN login_guard_stores; DROP TABLE mpcrm_iam.login_ip_attempts,mpcrm_iam.login_name_attempts,mpcrm_iam.login_ip_resets`); err != nil {
		t.Fatal(err)
	}
	if err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error { return reconcileAccounts(ctx, tx, false) }); err != nil {
		t.Fatal("upgrade", err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE mpcrm_iam.login_ip_attempts RENAME TO lost_store; CREATE TABLE mpcrm_iam.login_ip_attempts (LIKE mpcrm_iam.lost_store INCLUDING ALL)`); err != nil {
		t.Fatal(err)
	}
	if err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error { return reconcileAccounts(ctx, tx, false) }); err == nil {
		t.Fatal("replaced ban store accepted")
	}
}

func TestConfiguredLoginLimitsApplyAcrossRepositoryInstances(t *testing.T) {
	ctx := t.Context()
	_, pool, _ := recordFixture(t, nil)
	repo := (&Service{sessionPool: pool}).Accounts()
	addr := netip.MustParseAddr("203.0.113.8")
	bad := func(string, string) (bool, error) { return false, nil }
	for range 3 {
		if _, e := repo.AttemptLogin(ctx, addr, "somenonuser", bad); !errors.Is(e, iam.ErrInvalidCredential) {
			t.Fatal(e)
		}
	}
	limits := iam.DefaultLoginLimits()
	limits.IPInitial = 2
	limits.Name = 9
	configured := repo.WithLoginLimits(limits)
	if _, e := configured.AttemptLogin(ctx, addr, "somenonuser", bad); !errors.Is(e, iam.ErrLoginThrottled) {
		t.Fatal("lowered threshold failed to use stored streak", e)
	}
	if e := repo.LoginIPAllowed(ctx, addr); !errors.Is(e, iam.ErrLoginThrottled) {
		t.Fatal("another process ignored an active ban", e)
	}
}
