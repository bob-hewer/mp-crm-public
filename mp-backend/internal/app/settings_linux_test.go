package app

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/cli"
	"mpcrm/internal/config"
	testmetadata "mpcrm/internal/testutil/metadata"
)

const settingsURL = "/api/web/admin/environment"

type settingsFixture struct {
	credentials []byte
	browser     browserIAMClient
	process     *testProcess
	csrf        string
	revision    string
}

func settingsServer(t *testing.T) settingsFixture {
	t.Helper()
	if os.Getenv("MPCRM_TEST_SESSION_STORAGE") != "1" {
		t.Skip("requires isolated PostgreSQL and Redis")
	}
	db := testmetadata.Database(t).Config().ConnConfig
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	t.Cleanup(cancel)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	origin := "http://" + ln.Addr().String()
	t.Cleanup(func() { ln.Close() })
	for key, value := range map[string]string{
		"DB_HOST": db.Host, "DB_PORT": strconv.Itoa(int(db.Port)), "DB_USER": db.User, "DB_PASSWORD": db.Password, "DB_NAME": db.Database,
		"XDG_STATE_HOME": t.TempDir(), "METADATA_DIR": t.TempDir(), "STORAGE_DIR": t.TempDir(),
		"HTTP_ENABLED": "true", "HTTP_TRUSTED_ORIGIN": origin, "WORKFLOW_HTTP_ORIGINS": "https://original.example.org",
	} {
		t.Setenv(key, value)
	}
	i, err := loadInstallation()
	if err != nil {
		t.Fatal(err)
	}
	if err = i.migrate(ctx, io.Discard); err != nil {
		t.Fatal(err)
	}
	i.cfg.HTTPAddress = ln.Addr().String()
	ln.Close()
	a, err := i.open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	process := serveApp(t, a, io.Discard)
	jar, _ := cookiejar.New(nil)
	b := browserIAMClient{t: t, ctx: ctx, origin: origin, base: "http://" + i.cfg.HTTPAddress, client: &http.Client{Jar: jar, Timeout: 10 * time.Second}}
	var session struct{ CSRFToken string }
	credentials, _ := json.Marshal(map[string]string{"login": "settings@example.com", "password": rand.Text()})
	const iam = "/api/web/iam/"
	b.call("POST", iam+"register", "", credentials, 201, nil)
	b.call("POST", iam+"login/challenge", "", nil, 200, &session)
	b.call("POST", iam+"login", session.CSRFToken, credentials, 200, &session)
	revision := b.call("GET", settingsURL, "", nil, 200, nil).Get("ETag")
	return settingsFixture{credentials, b, process, session.CSRFToken, revision}
}

func (f settingsFixture) save(status int, reply any) {
	f.browser.t.Helper()
	data := fmt.Sprintf(`{"revision":%s,"changes":[{"name":"WORKFLOW_HTTP_ORIGINS","value":"https://approved.example.org"},{"name":"GOOGLE_OAUTH_CLIENT_ID","value":"new-client"}]}`, f.revision)
	f.browser.call("PUT", settingsURL, f.csrf, []byte(data), status, reply)
}

func (f settingsFixture) status() map[string]any {
	f.browser.t.Helper()
	var result map[string]any
	err := f.process.call(f.browser.ctx, func(frame cli.Frame) error {
		if frame.Type == "result" {
			result, _ = frame.Data.(map[string]any)
		}
		return nil
	}, "status")
	if err != nil {
		f.browser.t.Fatal(err)
	}
	return result
}

func TestInstallationRestartChecksBeforeStopping(t *testing.T) {
	f := settingsServer(t)
	// Simulate a required resource disappearing after startup.
	key := os.Getenv("XDG_STATE_HOME") + "/mpcrm/webhooks/key"
	if err := os.Rename(key, key+".held"); err != nil {
		t.Fatal(err)
	}
	var problem struct {
		Issues []struct{ Field, Code string }
	}
	f.save(400, &problem)
	if len(problem.Issues) != 1 || problem.Issues[0].Field != "WORKFLOW_HTTP_ORIGINS" || problem.Issues[0].Code != "installation_unavailable" {
		t.Fatalf("missing resource diagnostic: %+v", problem)
	}
	if current := f.browser.call("GET", settingsURL, "", nil, 200, nil).Get("ETag"); current != f.revision || f.status()["applicationState"] != "ready" {
		t.Fatal("failed checks stopped CRM or partially applied the batch")
	}
}

func (f settingsFixture) waitForState(want string) map[string]any {
	f.browser.t.Helper()
	for {
		status := f.status()
		if want == "ready" && status["applicationState"] == "start_pending" {
			f.browser.t.Fatalf("restart failed: %+v", status)
		}
		if status["applicationState"] == want {
			return status
		}
		select {
		case <-f.browser.ctx.Done():
			f.browser.t.Fatalf("expected %s, last status %+v", want, status)
		case <-time.After(25 * time.Millisecond):
		}
	}
}

func (f settingsFixture) origins(want string) {
	f.browser.t.Helper()
	var data struct{ Origins []string }
	f.browser.call("GET", "/api/web/admin/workflows/http-origins", "", nil, 200, &data)
	if len(data.Origins) != 1 || data.Origins[0] != want {
		f.browser.t.Fatal("workflow service did not use the expected origin")
	}
}

func TestInstallationRestartConfirmsAndKeepsLogin(t *testing.T) {
	f := settingsServer(t)
	var attempt struct{ Revision string }
	f.save(202, &attempt)
	status := f.waitForState("ready")
	if attempt.Revision == "" || status["settingsRevision"] != attempt.Revision || status["settingsFailure"] != nil {
		t.Fatalf("unexpected result %+v", status)
	}
	var auth struct{ State, CSRFToken string }
	f.browser.call("GET", "/api/web/iam/auth", "", nil, 200, &auth)
	if auth.State != "authenticated" || auth.CSRFToken != f.csrf {
		t.Fatal("lost session")
	}
	headers := f.browser.call("GET", settingsURL, "", nil, 200, nil)
	if headers.Get("ETag") != strconv.Quote(attempt.Revision) || headers.Get("X-Settings-Restart") != attempt.Revision {
		t.Fatal("browser and operator disagree")
	}
	f.origins("https://approved.example.org")
	f.save(409, nil)
	// A manual stop and resume must also use the accepted version.
	for _, cmd := range []string{"enter", "leave"} {
		if err := f.process.call(f.browser.ctx, nil, "maintenance", cmd); err != nil {
			t.Fatal(err)
		}
	}
	f.origins("https://approved.example.org")
}

// Hold a real command across the drain to introduce a fault after preflight,
// without racing the service restart or relying on a particular startup speed.
func (f settingsFixture) beginRestart(changes map[string]string) (string, context.CancelFunc) {
	t := f.browser.t
	t.Helper()
	ctx, release := context.WithCancel(f.browser.ctx)
	t.Cleanup(release)
	admitted := make(chan struct{}, 1)
	done := make(chan error, 1)
	go func() {
		done <- f.process.call(ctx, func(frame cli.Frame) error {
			select {
			case admitted <- struct{}{}:
			default:
			}
			return nil
		}, "echo", "-t", "hold", "-n", "1000", "--interval-ms", "100")
	}()
	select {
	case <-admitted:
	case err := <-done:
		t.Fatal(err)
	}
	var attempt struct{ Revision string }
	if changes == nil {
		f.save(202, &attempt)
	} else {
		f.change(changes, 202, &attempt)
	}
	if f.status()["applicationState"] != "applying_settings" {
		t.Fatal("missing restart progress")
	}
	return attempt.Revision, release
}

func TestInstallationRestartRejectsLostTrialAndReturnsToAccepted(t *testing.T) {
	f := settingsServer(t)
	attempt, release := f.beginRestart(nil)
	if err := os.Remove(os.Getenv("XDG_STATE_HOME") + "/mpcrm/settings/trial"); err != nil {
		t.Fatal(err)
	}
	release()
	status := f.waitForState("ready")
	if status["settingsFailure"] != "settings_unavailable" || status["settingsRestart"] != attempt {
		t.Fatalf("unexpected status %+v", status)
	}
	headers := f.browser.call("GET", settingsURL, "", nil, 200, nil)
	if headers.Get("ETag") != f.revision || headers.Get("X-Settings-Failure") != "settings_unavailable" || headers.Get("X-Settings-Restart") != attempt {
		t.Fatal("browser and operator disagree on rollback")
	}
	f.origins("https://original.example.org")
}

func TestInstallationRestartRefusesUnverifiedRollback(t *testing.T) {
	f := settingsServer(t)
	_, release := f.beginRestart(nil)
	key := os.Getenv("XDG_STATE_HOME") + "/mpcrm/settings-key/key"
	if err := os.Rename(key, key+".held"); err != nil {
		t.Fatal(err)
	}
	release()
	if status := f.waitForState(drainFailed); status["settingsFailure"] != nil {
		t.Fatal("claimed rollback without an authenticated accepted file", status)
	}
}

func TestInstallationRestartInterruptedDuringDrain(t *testing.T) {
	f := settingsServer(t)
	attempt, _ := f.beginRestart(nil)
	if err := f.process.call(f.browser.ctx, nil, "shutdown"); err != nil {
		t.Fatal(err)
	}
	if err := <-f.process.result; err != nil {
		t.Fatal(err)
	}
	// On a subsequent daemon start even the accepted connection can be down.
	// Keep operator control without replaying the trial or looping on startup.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := os.Getenv("REDIS_PORT")
	t.Setenv("REDIS_PORT", strconv.Itoa(listener.Addr().(*net.TCPAddr).Port))
	listener.Close()
	for launch := range 2 {
		i, err := loadInstallation()
		if err != nil {
			t.Fatal(err)
		}
		i.cfg.HTTPAddress = f.browser.base[len("http://"):]
		a, err := i.open(f.browser.ctx)
		if err != nil {
			t.Fatal(err)
		}
		f.process = serveApp(t, a, io.Discard)
		// Browser access can be unavailable, so inspect only the daemon socket.
		status := f.status()
		if status["settingsRestart"] != attempt || status["settingsFailure"] != "interrupted" {
			t.Fatalf("lost interrupted attempt: %+v", status)
		}
		if launch == 0 {
			if status["applicationState"] != "start_pending" || status["lastError"] != "Previous settings retained. Cannot resume CRM (redis_unavailable)." {
				t.Fatalf("expected safe offline status: %+v", status)
			}
			if err := f.process.call(f.browser.ctx, nil, "shutdown"); err != nil {
				t.Fatal(err)
			}
			if err := <-f.process.result; err != nil {
				t.Fatal(err)
			}
			t.Setenv("REDIS_PORT", port)
		} else {
			if status["applicationState"] != "ready" || strconv.Quote(status["settingsRevision"].(string)) != f.revision {
				t.Fatalf("wrong working version: %+v", status)
			}
			f.origins("https://original.example.org")
		}
	}
}

func TestInstallationRestartWaitsForOperatorWhenRecoveryFails(t *testing.T) {
	f := settingsServer(t)
	attempt, release := f.beginRestart(nil)
	key := os.Getenv("XDG_STATE_HOME") + "/mpcrm/webhooks/key"
	if err := os.Rename(key, key+".held"); err != nil {
		t.Fatal(err)
	}
	release()
	status := f.waitForState("start_pending")
	if status["settingsRestart"] != attempt || status["settingsFailure"] != "installation_unavailable" || status["lastError"] == nil {
		t.Fatalf("incomplete recovery status %+v", status)
	}
	if err := os.Rename(key+".held", key); err != nil {
		t.Fatal(err)
	}
	if err := f.process.call(f.browser.ctx, nil, "maintenance", "leave"); err != nil {
		t.Fatal(err)
	}
	f.origins("https://original.example.org")
	if h := f.browser.call("GET", settingsURL, "", nil, 200, nil); h.Get("ETag") != f.revision || h.Get("X-Settings-Restart") != attempt {
		t.Fatal("failed trial was retried")
	}
}

func (f settingsFixture) change(changes map[string]string, status int, reply any) {
	f.browser.t.Helper()
	items := []map[string]string{}
	for key, value := range changes {
		items = append(items, map[string]string{"name": key, "value": value})
	}
	data, err := json.Marshal(map[string]any{"revision": json.RawMessage(f.revision), "changes": items})
	if err != nil {
		f.browser.t.Fatal(err)
	}
	f.browser.call("PUT", settingsURL, f.csrf, data, status, reply)
}

func TestInstallationConnectionRefusalKeepsLogin(t *testing.T) {
	f := settingsServer(t)
	for field, code := range map[string]string{
		"DB_PASSWORD": "postgres_unavailable", "REDIS_PASSWORD": "redis_unavailable",
	} {
		var problem struct {
			Issues []struct{ Field, Code string }
		}
		f.change(map[string]string{field: rand.Text()}, 400, &problem)
		if len(problem.Issues) != 1 || problem.Issues[0].Field != field || problem.Issues[0].Code != code {
			t.Fatalf("expected a safe diagnostic for %s, got %+v", field, problem)
		}
		headers := f.browser.call("GET", settingsURL, "", nil, 200, nil)
		if headers.Get("ETag") != f.revision || headers.Get("X-Settings-Restart") != "" || f.status()["applicationState"] != "ready" {
			t.Fatal("failed preflight changed the active installation")
		}
	}
}

func (f settingsFixture) preparedDatabase() *pgxpool.Pool {
	t := f.browser.t
	t.Helper()
	if err := f.process.call(f.browser.ctx, nil, "maintenance", "enter"); err != nil {
		t.Fatal(err)
	}
	db := testmetadata.DatabaseFromTemplate(t, os.Getenv("DB_NAME"))
	if err := f.process.call(f.browser.ctx, nil, "maintenance", "leave"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := f.process.call(ctx, nil, "shutdown"); err != nil {
			t.Error(err)
		}
	})
	return db
}

func TestInstallationConnectionRequiresAdministratorSession(t *testing.T) {
	f := settingsServer(t)
	db := f.preparedDatabase()
	if _, err := db.Exec(f.browser.ctx, "UPDATE mpcrm_web_sessions SET revoked_at=clock_timestamp()"); err != nil {
		t.Fatal(err)
	}
	var problem struct {
		Issues []struct{ Field, Code string }
	}
	f.change(map[string]string{"DB_NAME": db.Config().ConnConfig.Database}, 400, &problem)
	if len(problem.Issues) != 1 || problem.Issues[0].Field != "DB_NAME" || problem.Issues[0].Code != "login_unavailable" {
		t.Fatalf("unexpected failure %+v", problem)
	}
	if f.browser.call("GET", settingsURL, "", nil, 200, nil).Get("ETag") != f.revision {
		t.Fatal("rejected candidate replaced the working connection")
	}
}

// The destination changes between the successful preflight and the second
// connection. The trial must not mark the old installation as damaged.
func TestInstallationConnectionRollbackProtectsOriginalSessions(t *testing.T) {
	f := settingsServer(t)
	db := f.preparedDatabase()
	changes := map[string]string{"DB_NAME": db.Config().ConnConfig.Database}
	attempt, release := f.beginRestart(changes)
	if _, err := db.Exec(f.browser.ctx, "UPDATE mpcrm_session_guard SET identity=gen_random_uuid()"); err != nil {
		t.Fatal(err)
	}
	release()
	status := f.waitForState("ready")
	if status["settingsFailure"] != "sessions_unavailable" || status["settingsRestart"] != attempt || strconv.Quote(status["settingsRevision"].(string)) != f.revision {
		t.Fatalf("wrong rollback status %+v", status)
	}
	if f.browser.call("GET", settingsURL, "", nil, 200, nil).Get("ETag") != f.revision {
		t.Fatal("lost original administrator access")
	}
	var problem struct {
		Issues []struct{ Field, Code string }
	}
	f.change(changes, 400, &problem)
	if len(problem.Issues) != 1 || problem.Issues[0].Code != "sessions_unavailable" {
		t.Fatalf("unexpected problem %+v", problem)
	}
	if f.browser.call("GET", settingsURL, "", nil, 200, nil).Get("X-Settings-Restart") != attempt {
		t.Fatal("rejected candidate caused another restart")
	}
}

func TestInstallationConnectionSwitchKeepsSessionAndOperatorCommands(t *testing.T) {
	f := settingsServer(t)
	db := f.preparedDatabase()
	name := db.Config().ConnConfig.Database
	for _, change := range []map[string]string{
		{"DB_PASSWORD": os.Getenv("DB_PASSWORD")}, {"REDIS_PASSWORD": os.Getenv("REDIS_PASSWORD")}, {"DB_NAME": name},
	} {
		var attempt struct{ Revision string }
		f.change(change, 202, &attempt)
		status := f.waitForState("ready")
		if status["settingsRevision"] != attempt.Revision || status["settingsFailure"] != nil || status["bundledDataServices"] != false {
			t.Fatalf("wrong connection status %+v", status)
		}
		f.revision = strconv.Quote(attempt.Revision)
		var rows []config.Variable
		if h := f.browser.call("GET", settingsURL, "", nil, 200, &rows); h.Get("ETag") != f.revision {
			t.Fatal("lost the administrator session after switching connections")
		}
		found := false
		for _, row := range rows {
			if _, edited := change[row.Name]; !edited {
				continue
			}
			found = true
			if row.Source != "override" || row.Original == nil {
				t.Fatal("changed setting lost its source")
			}
			if row.Name == "DB_NAME" {
				if row.Value == nil || *row.Value != name {
					t.Fatal("wrong active database")
				}
			} else if row.Configured == nil || !*row.Configured || row.Value != nil || row.Original.Value != nil {
				t.Fatal("exposed a connection password")
			}
		}
		if !found {
			t.Fatal("missing changed setting")
		}
	}
	for _, command := range [][]string{{"postgres", "status"}, {"redis", "status"}, {"maintenance", "enter"}, {"migrate", "status"}, {"maintenance", "leave"}} {
		if err := f.process.call(f.browser.ctx, nil, command...); err != nil {
			t.Fatal(err)
		}
	}
	// Withdrawing a grant on the selected database must affect this session.
	if _, err := db.Exec(f.browser.ctx, "DELETE FROM mpcrm_iam.administrators"); err != nil {
		t.Fatal(err)
	}
	f.browser.call("GET", settingsURL, "", nil, 403, nil)
}

// Prepare a second public port before changing the browser origin. Preserve
// the public Host and share a cookie jar, as browsers do across ports.
func (f settingsFixture) preparedAddress() browserIAMClient {
	t := f.browser.t
	t.Helper()
	upstream, err := url.Parse(f.browser.base)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httptest.NewServer(httputil.NewSingleHostReverseProxy(upstream))
	t.Cleanup(proxy.Close)
	b := f.browser
	b.base, b.origin = proxy.URL, proxy.URL
	return b
}

func (f *settingsFixture) reboot() {
	t := f.browser.t
	t.Helper()
	if err := f.process.call(f.browser.ctx, nil, "shutdown"); err != nil {
		t.Fatal(err)
	}
	if err := <-f.process.result; err != nil {
		t.Fatal(err)
	}
	i, err := loadInstallation()
	if err != nil {
		t.Fatal(err)
	}
	i.cfg.HTTPAddress = f.browser.base[len("http://"):]
	a, err := i.open(f.browser.ctx)
	if err != nil {
		t.Fatal(err)
	}
	f.process = serveApp(t, a, io.Discard)
}

func TestInstallationAddressRequiresNewAdministratorLogin(t *testing.T) {
	f := settingsServer(t)
	next := f.preparedAddress()
	var attempt struct{ Revision, LoginOrigin string }
	f.change(map[string]string{
		"HTTP_TRUSTED_ORIGIN": next.origin, "WORKFLOW_HTTP_ORIGINS": "https://approved.example.org",
	}, 202, &attempt)
	if attempt.LoginOrigin != next.origin || attempt.Revision == "" {
		t.Fatal("missing sign-in destination or attempt")
	}
	status := f.waitForState("awaiting_address_login")
	if status["settingsRestart"] != attempt.Revision || status["settingsLoginOrigin"] != next.origin || strconv.Quote(status["settingsRevision"].(string)) != f.revision {
		t.Fatalf("local readiness promoted a trial: %+v", status)
	}
	headers := f.browser.call("GET", settingsURL, "", nil, 200, nil)
	if headers.Get("ETag") != f.revision || headers.Get("X-Settings-Restart") != attempt.Revision || headers.Get("X-Settings-Login-Origin") != next.origin {
		t.Fatal("the original tab cannot recover the sign-in link after losing the PUT response")
	}
	const iam = "/api/web/iam/"
	var auth struct{ State, CSRFToken string }
	f.browser.call("GET", iam+"auth", "", nil, 200, &auth)
	if auth.State != "authenticated" || auth.CSRFToken != f.csrf {
		t.Fatal("the application page lost its session before confirmation")
	}
	next.call("GET", iam+"auth", "", nil, 200, &auth)
	if auth.State != "login_required" {
		t.Fatal("must sign in on the new port")
	}
	wrong := f.browser
	wrong.origin = next.origin
	wrong.call("POST", iam+"login/challenge", "", nil, 403, nil)
	wrong.base, wrong.origin = next.base, f.browser.origin
	wrong.call("POST", iam+"login/challenge", "", nil, 403, nil)
	next.call("POST", iam+"login/challenge", "", nil, 200, &auth)
	next.call("POST", iam+"login", auth.CSRFToken, []byte(`{"login":"settings@example.com","password":"wrong"}`), 401, nil)
	if f.status()["applicationState"] != "awaiting_address_login" {
		t.Fatal("a failed sign-in decided the trial")
	}
	next.call("POST", iam+"login/challenge", "", nil, 200, &auth)
	next.call("POST", iam+"login", auth.CSRFToken, f.credentials, 200, &auth)
	status = f.waitForState("ready")
	if status["settingsRevision"] != attempt.Revision || status["settingsLoginOrigin"] != nil || status["settingsFailure"] != nil {
		t.Fatalf("successful administrator sign-in did not promote the trial: %+v", status)
	}
	if h := next.call("GET", settingsURL, "", nil, 200, nil); h.Get("ETag") != strconv.Quote(attempt.Revision) || h.Get("X-Settings-Login-Origin") != "" {
		t.Fatal("the new session cannot see the confirmed version")
	}
	f.browser.call("POST", iam+"login/challenge", "", nil, 403, nil)
	f.reboot()
	if h := next.call("GET", settingsURL, "", nil, 200, nil); h.Get("ETag") != strconv.Quote(attempt.Revision) || h.Get("X-Settings-Login-Origin") != "" {
		t.Fatal("a daemon restart should retain the accepted origin and session")
	}
	f.browser = next
	f.origins("https://approved.example.org")
}

func TestInstallationAddressInterruptedBeforeLoginRestoresEntireBatch(t *testing.T) {
	f := settingsServer(t)
	next := f.preparedAddress()
	var attempt struct{ Revision string }
	f.change(map[string]string{
		"HTTP_TRUSTED_ORIGIN": next.origin, "WORKFLOW_HTTP_ORIGINS": "https://approved.example.org",
	}, 202, &attempt)
	f.waitForState("awaiting_address_login")
	if err := f.process.call(f.browser.ctx, nil, "maintenance", "enter"); err == nil {
		t.Fatal("maintenance was allowed to take over a trial")
	}
	next.call("GET", "/api/v1/openapi.json", "", nil, 503, nil)
	f.reboot()
	status := f.waitForState("ready")
	if status["settingsFailure"] != "interrupted" || status["settingsRestart"] != attempt.Revision ||
		strconv.Quote(status["settingsRevision"].(string)) != f.revision || status["settingsLoginOrigin"] != nil {
		t.Fatalf("wrong recovery status %+v", status)
	}
	f.origins("https://original.example.org")
	headers := f.browser.call("GET", settingsURL, "", nil, 200, nil)
	if headers.Get("X-Settings-Failure") != "interrupted" || headers.Get("X-Settings-Login-Origin") != "" {
		t.Fatal("interrupted sign-in still pending")
	}
	next.call("POST", "/api/web/iam/login/challenge", "", nil, 403, nil)
}

func TestInstallationAddressRejectsMemberAndLostTrial(t *testing.T) {
	f := settingsServer(t)
	next := f.preparedAddress()
	var invitation struct{ URL string }
	f.browser.call("POST", "/api/web/admin/iam/invitations", f.csrf, []byte(`{"login":"member@example.com"}`), 201, &invitation)
	link, err := url.Parse(invitation.URL)
	if err != nil {
		t.Fatal("invalid invitation")
	}
	values, err := url.ParseQuery(link.Fragment)
	if err != nil {
		t.Fatal("invalid invitation fragment")
	}
	const iam = "/api/web/iam/"
	member := map[string]string{"login": "member@example.com", "password": rand.Text(), "invitationKey": values.Get("invitationKey")}
	data, _ := json.Marshal(member)
	f.browser.call("POST", iam+"register", "", data, 201, nil)
	delete(member, "invitationKey")
	data, _ = json.Marshal(member)
	var attempt struct{ Revision string }
	f.change(map[string]string{"HTTP_TRUSTED_ORIGIN": next.origin}, 202, &attempt)
	f.waitForState("awaiting_address_login")
	var auth struct{ CSRFToken string }
	next.call("POST", iam+"login/challenge", "", nil, 200, &auth)
	next.call("POST", iam+"login", auth.CSRFToken, data, 401, nil)
	if f.status()["applicationState"] != "awaiting_address_login" {
		t.Fatal("ordinary member confirmed the address")
	}
	// The checked file can disappear during the wait. Never substitute the
	// in-memory edits, even when credentials and the new route are valid.
	if err := os.Remove(os.Getenv("XDG_STATE_HOME") + "/mpcrm/settings/trial"); err != nil {
		t.Fatal(err)
	}
	next.call("POST", iam+"login/challenge", "", nil, 200, &auth)
	next.call("POST", iam+"login", auth.CSRFToken, f.credentials, 503, nil)
	status := f.waitForState("ready")
	if status["settingsFailure"] != "settings_unavailable" || status["settingsRestart"] != attempt.Revision ||
		status["settingsLoginOrigin"] != nil || strconv.Quote(status["settingsRevision"].(string)) != f.revision {
		t.Fatalf("wrong recovery status %+v", status)
	}
	if f.browser.call("GET", settingsURL, "", nil, 200, nil).Get("ETag") != f.revision {
		t.Fatal("failed address confirmation lost the original session")
	}
}

func TestInstallationAddressUnchangedKeepsSession(t *testing.T) {
	f := settingsServer(t)
	var attempt struct{ Revision, LoginOrigin string }
	f.change(map[string]string{"HTTP_TRUSTED_ORIGIN": f.browser.origin}, 202, &attempt)
	status := f.waitForState("ready")
	if attempt.LoginOrigin != "" || status["settingsRevision"] != attempt.Revision || status["settingsLoginOrigin"] != nil {
		t.Fatalf("the same origin should not require a login: %+v", status)
	}
	var auth struct{ State, CSRFToken string }
	f.browser.call("GET", "/api/web/iam/auth", "", nil, 200, &auth)
	if auth.State != "authenticated" || auth.CSRFToken != f.csrf {
		t.Fatal("lost the original login at the same address")
	}
}

func (f *settingsFixture) reset(names ...string) {
	f.browser.t.Helper()
	items := make([]map[string]any, len(names))
	for index, name := range names {
		items[index] = map[string]any{"name": name, "reset": true}
	}
	data, err := json.Marshal(map[string]any{"revision": json.RawMessage(f.revision), "changes": items})
	if err != nil {
		f.browser.t.Fatal(err)
	}
	f.browser.call("PUT", settingsURL, f.csrf, data, 202, nil)
	f.waitForState("ready")
}

func TestInstallationApplicationProxyAndLoginLimits(t *testing.T) {
	// The original proxy is prepared on another path. Direct sign-ins are
	// still supported and a reset must not require using that path.
	t.Setenv("HTTP_TRUSTED_PROXY", "192.0.2.20")
	f := settingsServer(t)
	const key = "HTTP_TRUSTED_PROXY"
	const challenge = "/api/web/iam/login/challenge"
	for _, bad := range []struct{ proxy, address, code string }{
		{"https://example.org", "", "invalid_host"},
		{"127.0.0.2", "192.0.2.1", "proxy_mismatch"},
		{"127.0.0.1", "", "invalid_forwarded_address"},
		{"127.0.0.1", "192.0.2.1, 192.0.2.2", "invalid_forwarded_address"},
	} {
		f.browser.address = bad.address
		var problem struct {
			Issues []struct{ Field, Code string }
		}
		f.change(map[string]string{key: bad.proxy, "LOGIN_IP_INITIAL_ATTEMPTS": "1"}, 400, &problem)
		if len(problem.Issues) != 1 || problem.Issues[0].Field != key || problem.Issues[0].Code != bad.code {
			t.Fatalf("expected proxy diagnostic %s, got %+v", bad.code, problem)
		}
	}
	f.browser.address = "192.0.2.1"
	f.change(map[string]string{key: "127.0.0.1", "LOGIN_IP_INITIAL_ATTEMPTS": "1"}, 202, nil)
	f.waitForState("ready")
	var token struct{ CSRFToken string }
	f.browser.call("POST", challenge, "", nil, 200, &token)
	f.browser.call("POST", "/api/web/iam/login", token.CSRFToken, []byte(`{"login":"unknown@example.org","password":"wrong"}`), 429, nil)
	f.browser.call("POST", challenge, "", nil, 429, nil)
	f.browser.address = "192.0.2.2"
	f.browser.call("POST", challenge, "", nil, 200, nil)
	f.browser.address = "192.0.2.1"
	f.revision = f.browser.call("GET", settingsURL, "", nil, 200, nil).Get("ETag")
	f.change(map[string]string{key: ""}, 202, nil)
	f.waitForState("ready")
	f.browser.call("POST", challenge, "", nil, 200, nil)
	f.revision = f.browser.call("GET", settingsURL, "", nil, 200, nil).Get("ETag")
	f.reset(key, "LOGIN_IP_INITIAL_ATTEMPTS")
	f.browser.call("POST", challenge, "", nil, 200, nil)
}
