package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"strings"
	"testing"
	"time"
)

// Use separate cookie jars for failed login requests and previously issued
// sessions. Every attempted password goes through the challenge and CSRF flow.
func testLoginRestrictions(t *testing.T, admin, member browserIAMClient, adminLogin, memberLogin []byte, adminID string) {
	t.Helper()
	const (
		challenge     = "/api/web/iam/login/challenge"
		login         = "/api/web/iam/login"
		session       = "/api/web/iam/session"
		reset         = "/api/web/admin/iam/login-ip/reset"
		primary       = "198.51.100.10"
		ipCooldown    = time.Hour
		loginCooldown = 10 * time.Minute
	)
	type csrf struct{ CSRFToken string }
	newBrowser := func(address string) browserIAMClient {
		t.Helper()
		jar, err := cookiejar.New(nil)
		if err != nil {
			t.Fatal(err)
		}
		b := admin
		b.address = address
		b.client = &http.Client{Jar: jar, Timeout: 10 * time.Second}
		return b
	}
	prepare := func(b browserIAMClient) string {
		t.Helper()
		var token csrf
		b.call("POST", challenge, "", nil, http.StatusOK, &token)
		if token.CSRFToken == "" {
			t.Fatal("missing challenge for admitted browser")
		}
		return token.CSRFToken
	}
	throttled := func(b browserIAMClient, path, token string, credentials []byte, cooldown time.Duration) {
		t.Helper()
		var problem map[string]json.RawMessage
		b.call("POST", path, token, credentials, http.StatusTooManyRequests, &problem)
		// A temporary block exposes only the shared error code and countdown.
		var retry int
		if len(problem) != 2 || string(problem["error"]) != `"too_many_login_attempts"` ||
			json.Unmarshal(problem["retryAfterSeconds"], &retry) != nil || retry < 1 || retry > int(cooldown/time.Second) {
			t.Fatalf("%s returned %d fields, error %s and retryAfterSeconds %s", path, len(problem), problem["error"], problem["retryAfterSeconds"])
		}
	}
	attempt := func(b browserIAMClient, credentials []byte, want int) {
		t.Helper()
		token := prepare(b)
		if want == http.StatusUnauthorized {
			// This fixture allows two failures per login, including unknown names.
			var problem map[string]json.RawMessage
			b.call("POST", login, token, credentials, want, &problem)
			if len(problem) != 2 || string(problem["error"]) != `"unauthorized"` || string(problem["remainingAttempts"]) != "1" {
				t.Fatalf("login returned %d fields, error %s and remainingAttempts %s", len(problem), problem["error"], problem["remainingAttempts"])
			}
			return
		}
		b.call("POST", login, token, credentials, want, nil)
	}
	unknown := func(n int) []byte {
		return []byte(fmt.Sprintf(`{"login":"missing%d@example.com","password":"irrelevant"}`, n))
	}
	a := newBrowser(primary)
	attempt(a, unknown(1), 401)
	attempt(a, unknown(2), 401)
	attempt(a, adminLogin, 200)
	attempt(a, unknown(3), 401)
	attempt(a, unknown(4), 401)

	pending := newBrowser(primary)
	beforeBan := prepare(pending)
	throttled(a, login, prepare(a), unknown(5), ipCooldown)
	throttled(a, challenge, "", nil, ipCooldown)
	throttled(pending, login, beforeBan, adminLogin, ipCooldown)
	pending.call("GET", session, "", nil, 401, nil)

	// The IP ban limits password admission. Existing sessions remain intact,
	// including on the same address. An ordinary member cannot clear the ban.
	admin.address, member.address = primary, primary
	var operator struct{ SubjectID, CSRFToken string }
	var user csrf
	admin.call("GET", session, "", nil, 200, &operator)
	if operator.SubjectID != adminID || operator.CSRFToken == "" {
		t.Fatal("lost administrator session during IP ban")
	}
	member.call("GET", session, "", nil, 200, &user)
	target := []byte(fmt.Sprintf(`{"ip":%q}`, primary))
	member.call("POST", reset, user.CSRFToken, target, 403, nil)
	admin.call("POST", "/api/v1/admin/iam/login-ip/reset", operator.CSRFToken, target, 404, nil)
	admin.call("POST", reset, "", target, 403, nil)
	throttled(a, challenge, "", nil, ipCooldown)
	admin.call("POST", reset, operator.CSRFToken, target, 204, nil)
	attempt(a, adminLogin, 200)

	// A login cooldown follows the normalized login across IPs. Another
	// account on the same network can still sign in.
	b, c := newBrowser("198.51.100.20"), newBrowser("198.51.100.30")
	var invited struct{ Login string }
	if err := json.Unmarshal(memberLogin, &invited); err != nil {
		t.Fatal(err)
	}
	wrong := []byte(fmt.Sprintf(`{"login":%q,"password":"wrong"}`, strings.ToUpper(invited.Login)))
	attempt(b, wrong, 401)
	throttled(b, login, prepare(b), wrong, loginCooldown)
	throttled(c, login, prepare(c), memberLogin, loginCooldown)
	attempt(c, adminLogin, 200)
}
