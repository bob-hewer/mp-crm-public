package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mpcrm/internal/api/web"
	"mpcrm/internal/config"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
	testmetadata "mpcrm/internal/testutil/metadata"
)

func TestBrowserCredentialLifecycle(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	conn := pool.Config().ConnConfig
	db, err := postgres.Open(ctx, config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	catalog := databaseCatalogService(t.TempDir(), filepath.Join(t.TempDir(), "state"), db)
	if err = catalog.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	sessions := db.SessionRepository()
	if err = sessions.Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}
	accounts := db.Accounts()
	manager := iam.NewSessionManager(sessions, nil, time.Hour, false)
	const origin = "https://crm.example.com"
	router := web.NewRouter(origin, webProviders(accounts, manager, catalog, db.Records(catalog.Snapshot)))
	type auth struct {
		CSRFToken          string
		SubjectID          string
		URL                string
		Name, Email, Login string
		Field              string
		Administrator      bool
		ACLRevision        int64
		Error              string
		cookie             *http.Cookie
	}
	call := func(who auth, method, path, body string, want int) auth {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Origin", origin)
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		if who.cookie != nil {
			req.AddCookie(who.cookie)
		}
		if who.CSRFToken != "" {
			req.Header.Set("X-CSRF-Token", who.CSRFToken)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s %s: %d want %d", method, path, w.Code, want)
		}
		var result auth
		if w.Body.Len() > 0 {
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
		}
		for _, c := range w.Result().Cookies() {
			if c.MaxAge >= 0 {
				result.cookie = c
			}
		}
		return result
	}
	login := func(name, password string, remember bool) auth {
		t.Helper()
		challenge := call(auth{}, "POST", "/iam/login/challenge", "", 200)
		payload, _ := json.Marshal(map[string]any{"login": name, "password": password, "rememberMe": remember})
		grant := call(challenge, "POST", "/iam/login", string(payload), 200)
		if grant.cookie == nil || !grant.cookie.HttpOnly || !grant.cookie.Secure || grant.cookie.Expires.IsZero() == remember {
			t.Fatal("session persistence mismatch")
		}
		return grant
	}
	const adminName = "initial.admin"
	const memberName = "invited.user"
	const pass = "account test password"
	const adminEmail = "initial@example.com"
	const invitedEmail = "invited@example.com"
	register := func(name, email, username, key string, want int) auth {
		t.Helper()
		body := map[string]string{"name": name, "email": email, "login": username, "password": pass}
		if key != "" {
			body["invitationKey"] = key
		}
		payload, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		result := call(auth{}, "POST", "/iam/register", string(payload), want)
		if result.cookie != nil {
			t.Fatal("registration created a session")
		}
		return result
	}
	register("  Initial Admin ", adminEmail, adminName, "", 201)
	admin := login(adminName, pass, false)
	admin.SubjectID = call(admin, "GET", "/iam/session", "", 200).SubjectID
	profile := call(admin, "GET", "/profile", "", 200)
	if profile.Name != "Initial Admin" || profile.Email != adminEmail || profile.Login != adminName {
		t.Fatal("incomplete administrator profile")
	}
	issued := call(admin, "POST", "/admin/iam/invitations", `{"login":"Invited@Example.com"}`, 201)
	invitation, ok := strings.CutPrefix(issued.URL, origin+"/register#invitationKey=")
	if !ok || invitation == "" {
		t.Fatal("missing invitation")
	}
	inviteBody, _ := json.Marshal(map[string]string{"invitationKey": invitation})
	target := call(auth{}, "POST", "/iam/invitations/preview", string(inviteBody), 200)
	if target.Email != invitedEmail || target.Login != "" {
		t.Fatal("unexpected invitation target")
	}
	register("Invited User", "other@example.com", memberName, invitation, 403)
	if conflict := register("Invited User", invitedEmail, adminName, invitation, 409); conflict.Field != "login" {
		t.Fatal("username conflict missing")
	}
	register("Invited User", invitedEmail, memberName, invitation, 201)
	call(auth{}, "POST", "/iam/invitations/preview", string(inviteBody), 403)
	member := login(" Invited@Example.com ", pass, true)
	id := call(member, "GET", "/iam/session", "", 200).SubjectID
	profile = call(member, "GET", "/profile", "", 200)
	if profile.Name != "Invited User" || profile.Email != invitedEmail || profile.Login != memberName || profile.SubjectID != id {
		t.Fatal("incomplete invited profile")
	}
	path := "/admin/iam/accounts/" + id
	statusPath := path + "/administrator"
	state := call(admin, "GET", statusPath, "", 200)
	if state.Administrator || state.ACLRevision < 1 {
		t.Fatal("newly invited user has unexpected grants")
	}
	change := func(on bool, revision int64) string {
		body, _ := json.Marshal(map[string]any{"administrator": on, "aclRevision": revision})
		return string(body)
	}
	self := "/admin/iam/accounts/" + admin.SubjectID + "/administrator"
	if call(admin, "PUT", self, change(false, state.ACLRevision), 409).Error != "last_administrator" {
		t.Fatal("expected the last administrator warning")
	}
	promotion := change(true, state.ACLRevision)
	call(member, "GET", statusPath, "", 403)
	call(member, "PUT", statusPath, promotion, 403)
	call(auth{cookie: admin.cookie}, "PUT", statusPath, promotion, 403)
	call(admin, "PUT", statusPath, `{"administrator":true}`, 400)
	call(admin, "PUT", statusPath, promotion, 204)
	promoted := call(member, "GET", statusPath, "", 200)
	if !promoted.Administrator || promoted.ACLRevision <= state.ACLRevision {
		t.Fatal("existing session did not gain administrator rights")
	}
	call(admin, "PUT", statusPath, change(false, state.ACLRevision), 409)
	call(member, "PUT", statusPath, change(false, promoted.ACLRevision), 204)
	call(member, "GET", statusPath, "", 403)
	if call(admin, "GET", statusPath, "", 200).Administrator {
		t.Fatal("revoked status remained visible")
	}
	call(auth{cookie: admin.cookie}, "POST", path+"/block", `{"blocked":true}`, 403)
	call(member, "POST", "/admin/iam/accounts/"+admin.SubjectID+"/password-reset", "", 403)
	call(admin, "POST", path+"/block", `{"blocked":true}`, 204)
	call(member, "GET", "/iam/session", "", 401)
	call(admin, "POST", path+"/block", `{"blocked":false}`, 204)
	call(member, "GET", "/iam/session", "", 401)
	member = login(memberName, pass, false)
	grant := call(admin, "POST", path+"/password-reset", "", 201)
	resetKey, ok := strings.CutPrefix(grant.URL, origin+"/reset-password#resetKey=")
	if !ok || resetKey == "" {
		t.Fatal("missing recovery grant")
	}
	payload, _ := json.Marshal(map[string]string{"resetKey": resetKey, "newPassword": "new user password"})
	call(auth{}, "POST", "/iam/password/reset", string(payload), 204)
	call(auth{}, "POST", "/iam/password/reset", string(payload), 401)
	call(member, "GET", "/iam/session", "", 401)
	member = login(memberName, "new user password", true)
	next := call(member, "POST", "/iam/session/rotate", `{"rememberMe":true}`, 200)
	if next.cookie == nil || next.cookie.Expires.IsZero() || next.cookie.Value == member.cookie.Value || next.CSRFToken == member.CSRFToken {
		t.Fatal("failed session rotation")
	}
	call(member, "GET", "/iam/session", "", 401)
	call(next, "POST", "/iam/password/change", `{"currentPassword":"new user password","newPassword":"second user password"}`, 204)
	call(next, "GET", "/iam/session", "", 401)
	a := login(memberName, "second user password", true)
	b := login(invitedEmail, "second user password", false)
	call(a, "POST", "/iam/sessions/revoke", "", 204)
	call(a, "GET", "/iam/session", "", 401)
	call(b, "GET", "/iam/session", "", 401)
	call(admin, "GET", "/iam/session", "", 200)
}
