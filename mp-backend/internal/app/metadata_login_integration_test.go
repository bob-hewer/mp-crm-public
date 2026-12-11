package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/config"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/iam"
	"mpcrm/internal/migrations"
	"mpcrm/internal/postgres"
	testmetadata "mpcrm/internal/testutil/metadata"
)

// Use the production listener and browser routes on an ephemeral loopback port.
// The SQL repository also exercises the session manager's cache-miss path.
func TestBrowserAdministratorPublishesDurableMetadata(t *testing.T) {
	pool := testmetadata.Database(t)
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	conn := pool.Config().ConnConfig
	dbCfg := config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database}
	const origin = "http://crm.example.com"
	const manager = "/api/web/admin/metadata"
	const auth = "/api/web/iam/"
	root, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	var accounts *postgres.AccountRepository
	start := func(first bool) (string, func()) {
		t.Helper()
		db, err := postgres.Open(ctx, dbCfg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { db.Close() })
		store := databaseCatalogService(root, state, db)
		if err := store.Publish(ctx); err != nil {
			t.Fatal(err)
		}
		repo := db.SessionRepository()
		if err := repo.Prepare(ctx, first); err != nil {
			t.Fatal(err)
		}
		sessions := iam.NewSessionManager(repo, nil, time.Hour, false)
		accounts = db.Accounts()
		srv, err := openHTTP(config.Config{HTTPAddress: "127.0.0.1:0", HTTPTrustedOrigin: origin}, sessions, webProviders(accounts, sessions, store), recordAPI{})
		if err != nil {
			t.Fatal(err)
		}
		stop := func() {
			if err := srv.Shutdown(context.Background()); err != nil {
				t.Error(err)
			}
			db.Close()
		}
		return "http://" + srv.Addr().String(), stop
	}
	base, stop := start(true)
	defer func() { stop() }()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Jar: jar, Timeout: 10 * time.Second}
	call := func(method, path, csrf string, body []byte, want int, out any) {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, base+path, bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Origin", origin)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if csrf != "" {
			req.Header.Set("X-CSRF-Token", csrf)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != want {
			t.Fatalf("%s %s returned %d, want %d", method, path, resp.StatusCode, want)
		}
		if out != nil {
			if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
				t.Fatal(err)
			}
		} else if _, err := io.Copy(io.Discard, resp.Body); err != nil {
			t.Fatal(err)
		}
	}
	marshal := func(in any) []byte {
		t.Helper()
		body, err := json.Marshal(in)
		if err != nil {
			t.Fatal(err)
		}
		return body
	}
	getView := func() metadata.ManagerView {
		t.Helper()
		var v metadata.ManagerView
		call("GET", manager, "", nil, 200, &v)
		return v
	}
	hasObject := func(v metadata.ManagerView, key string) bool {
		return slices.ContainsFunc(v.Objects, func(o metadata.ManagerObjectView) bool { return o.Key == key })
	}

	call("GET", manager, "", nil, 401, nil)
	var availability struct{ FirstAdminAvailable bool }
	call("GET", auth+"register", "", nil, 200, &availability)
	if !availability.FirstAdminAvailable {
		t.Fatal("System record unexpectedly closed first administrator registration")
	}
	const login = "admin@example.com"
	credentials := marshal(map[string]string{"login": login, "password": rand.Text()})
	call("POST", auth+"register", "", credentials, 201, nil)
	call("GET", auth+"register", "", nil, 200, &availability)
	if availability.FirstAdminAvailable {
		t.Fatal("administrator registration remained open")
	}
	users := pgx.Identifier{migrations.Namespace, schema.ObjectTable("User")}.Sanitize()
	var uid, userType string
	if err := pool.QueryRow(ctx, fmt.Sprintf("SELECT id::text,%s FROM %s WHERE %s=$1", schema.AttributeColumn("userType"), users, schema.AttributeColumn("login")), login).Scan(&uid, &userType); err != nil {
		t.Fatal(err)
	}
	if uid == iam.SystemUserID || userType != "user" {
		t.Fatal("registered browser principal was not a human User")
	}
	var challenge, session struct{ CSRFToken string }
	call("POST", auth+"login/challenge", "", nil, 200, &challenge)
	if challenge.CSRFToken == "" {
		t.Fatal("challenge is missing CSRF token")
	}
	call("POST", auth+"login", "", credentials, 403, nil)
	call("POST", auth+"login", challenge.CSRFToken, credentials, 200, &session)
	if session.CSRFToken == "" || session.CSRFToken == challenge.CSRFToken {
		t.Fatal("login did not issue a distinct session")
	}
	var who struct{ SubjectID, CSRFToken string }
	call("GET", auth+"session", "", nil, 200, &who)
	if who.SubjectID != uid || who.CSRFToken != session.CSRFToken {
		t.Fatal("session does not represent the registered User")
	}
	call("GET", "/api/v1/admin/metadata", "", nil, 404, nil)
	initial := getView()
	if len(initial.Revision) != 64 || !hasObject(initial, "User") || hasObject(initial, "ProjectSite") {
		t.Fatalf("unexpected initial metadata at %s", initial.Revision)
	}

	const spec = `{"fields":{"title":{"type":"short_text"}}}`
	save := func(revision, object, doc string) []byte {
		return marshal(map[string]any{"revision": revision, "objects": map[string]json.RawMessage{object: json.RawMessage(doc)}})
	}
	var saved struct{ Revision string }
	body := save(initial.Revision, "ProjectSite", spec)
	call("POST", manager, "", body, 403, nil)
	call("POST", manager, session.CSRFToken, body, 200, &saved)
	if saved.Revision == "" || saved.Revision == initial.Revision {
		t.Fatal("explicit save did not publish a new revision")
	}
	view := getView()
	if view.Revision != saved.Revision || !hasObject(view, "ProjectSite") {
		t.Fatal("GET did not load the committed snapshot")
	}
	path := filepath.Join(root, "definition", "objects", "ProjectSite.json")
	readSpec := func() {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil || string(data) != spec {
			t.Fatalf("persisted source = %q, error %v", data, err)
		}
	}
	readSpec()
	var physical bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND column_name=$3 AND data_type='text')`, migrations.Namespace, schema.ObjectTable("ProjectSite"), schema.AttributeColumn("title")).Scan(&physical); err != nil || !physical {
		t.Fatal("published field missing from PostgreSQL", err)
	}
	// A protected-only edit is discarded and leaves the committed digest unchanged.
	call("POST", manager, session.CSRFToken, save(saved.Revision, "User", spec), 200, nil)
	call("POST", manager, session.CSRFToken, save(initial.Revision, "ProjectSite", `{}`), 409, nil)
	readSpec()
	if _, err := os.Lstat(filepath.Join(filepath.Dir(path), "User.json")); !os.IsNotExist(err) {
		t.Fatal("protected edit created a User override", err)
	}
	if got := getView(); got.Revision != saved.Revision {
		t.Fatal("protected or stale save changed the active metadata")
	}
	// A GET is served from the accepted catalog even when an operator has
	// started editing an instance file but has not explicitly applied it.
	if err = os.WriteFile(path, []byte("{"), 0660); err != nil {
		t.Fatal(err)
	}
	if got := getView(); got.Revision != saved.Revision || !hasObject(got, "ProjectSite") {
		t.Fatal("GET reparsed an unpublished source")
	}
	if err = os.WriteFile(path, []byte(spec), 0660); err != nil {
		t.Fatal(err)
	}

	// Rebuild the HTTP surface, SQL pool, catalog and session manager. The
	// browser retains its original cookie and the target files stay in place.
	stop()
	base, stop = start(false)
	call("GET", auth+"session", "", nil, 200, &who)
	if who.SubjectID != uid {
		t.Fatal("restored session lost its durable subject")
	}
	restored := getView()
	if restored.Revision != saved.Revision || !hasObject(restored, "ProjectSite") {
		t.Fatal("published manager metadata failed to survive restart")
	}
	readSpec()
	// Membership alone never grants access to the configuration manager.
	const invitedLogin = "member@example.com"
	key, err := accounts.IssueInvitation(ctx, iam.Principal{SubjectID: uid}, invitedLogin, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	memberJar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	client.Jar = memberJar
	memberPassword := rand.Text()
	call("POST", auth+"register", "", marshal(map[string]string{"login": invitedLogin, "password": memberPassword, "invitationKey": key}), 201, nil)
	call("POST", auth+"login/challenge", "", nil, 200, &challenge)
	call("POST", auth+"login", challenge.CSRFToken, marshal(map[string]string{"login": invitedLogin, "password": memberPassword}), 200, &session)
	call("GET", auth+"session", "", nil, 200, &who)
	if who.SubjectID == "" || who.SubjectID == uid || who.SubjectID == iam.SystemUserID {
		t.Fatal("invited account did not receive its own browser session")
	}
	call("GET", manager, "", nil, 403, nil)
	call("POST", manager, session.CSRFToken, save(saved.Revision, "UnpublishedByMember", spec), 403, nil)
	if _, err := os.Lstat(filepath.Join(filepath.Dir(path), "UnpublishedByMember.json")); !os.IsNotExist(err) {
		t.Fatal("unprivileged save created an object", err)
	}
	// An existing browser cookie cannot continue authenticating a User whose
	// stored identity type no longer permits browser login.
	tag, err := pool.Exec(ctx, fmt.Sprintf("UPDATE %s SET %s='api' WHERE id=$1", users, schema.AttributeColumn("userType")), who.SubjectID)
	if err != nil || tag.RowsAffected() != 1 {
		t.Fatal("change account type", err)
	}
	call("GET", auth+"session", "", nil, 401, nil)
	call("GET", manager, "", nil, 401, nil)

}
