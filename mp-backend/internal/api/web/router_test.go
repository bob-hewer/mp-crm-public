package web

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/iam"
)

const origin = "https://crm.example.test"

type testIAM struct{ prepared, loggedIn, revoked int }

func (s *testIAM) PrepareLogin(context.Context, netip.Addr) (iam.Grant, error) {
	s.prepared++
	return iam.Grant{Token: "pre", CSRFToken: "pre-csrf"}, nil
}
func (s *testIAM) ChallengeCSRF(_ context.Context, token string) (string, error) {
	if token != "pre" {
		return "", iam.ErrInvalidCredential
	}
	return "pre-csrf", nil
}
func (s *testIAM) Login(_ context.Context, _ netip.Addr, challenge, login, password string) (iam.Grant, error) {
	s.loggedIn++
	if challenge != "pre" || login != "a" || password != "b" {
		return iam.Grant{}, iam.ErrInvalidCredential
	}
	return iam.Grant{Token: "signed-in", CSRFToken: "session-csrf"}, nil
}
func (s *testIAM) AuthenticateSession(_ context.Context, t string) (iam.Session, error) {
	if t == "offline" {
		return iam.Session{}, errors.New("private upstream error")
	}
	if t != "signed-in" || s.revoked > 0 {
		return iam.Session{}, iam.ErrInvalidCredential
	}
	return iam.Session{Principal: iam.Principal{SubjectID: "account"}, CSRFToken: "session-csrf"}, nil
}
func (s *testIAM) Logout(_ context.Context, t string) error { s.revoked++; return nil }
func call(h http.Handler, m, path, body string, headers ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(m, path, strings.NewReader(body))
	for i := 0; i < len(headers); i += 2 {
		r.Header.Add(headers[i], headers[i+1])
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}
func TestLoginSequence(t *testing.T) {
	s := new(testIAM)
	h := NewRouter(origin, Providers{Sessions: s, Login: s})
	w := call(h, "POST", "/iam/login/challenge", "", "Origin", origin)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	challenge := w.Result().Cookies()
	if len(challenge) != 1 || !strings.HasPrefix(challenge[0].Name, "__Host-mpcrm-login-challenge-") || !challenge[0].Secure || !challenge[0].HttpOnly || challenge[0].Path != "/" || challenge[0].Domain != "" || challenge[0].SameSite != http.SameSiteLaxMode {
		t.Fatal(challenge)
	}
	var response struct{ CSRFToken string }
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil || response.CSRFToken != "pre-csrf" {
		t.Fatal(w.Body.String())
	}
	oldName := strings.Replace(challenge[0].Name, "login-challenge-", "prelogin-", 1)
	if stale := call(h, "POST", "/iam/login", `{"login":"a","password":"b"}`, "Origin", origin, "Cookie", oldName+"=pre", "X-CSRF-Token", "pre-csrf", "Content-Type", "application/json"); stale.Code != 403 || s.loggedIn != 0 {
		t.Fatal("old challenge cookie was accepted", stale.Code)
	}
	login := func(csrf string) *httptest.ResponseRecorder {
		return call(h, "POST", "/iam/login", `{"login":"a","password":"b"}`, "Origin", origin, "Cookie", challenge[0].Name+"=pre", "X-CSRF-Token", csrf, "Content-Type", "application/json")
	}
	if w = login("wrong"); w.Code != 403 || s.loggedIn != 0 {
		t.Fatal(w.Code, s.loggedIn)
	}
	if w = login("pre-csrf"); w.Code != 200 || s.loggedIn != 1 {
		t.Fatal(w.Code, s.loggedIn)
	}
	cookies := w.Result().Cookies()
	var session, expired *http.Cookie
	for _, c := range cookies {
		if strings.HasPrefix(c.Name, "__Host-mpcrm-session-") {
			session = c
		} else if c.Name == challenge[0].Name {
			expired = c
		}
	}
	if expired == nil || expired.MaxAge >= 0 || expired.Value != "" {
		t.Fatal("challenge cookie survived successful login", cookies)
	}
	if session == nil || session.Value != "signed-in" || !session.Secure || !session.HttpOnly || session.Domain != "" || session.Path != "/" || session.SameSite != http.SameSiteLaxMode {
		t.Fatal(cookies)
	}
	cookie := session.Name + "=" + session.Value
	if w = call(h, "GET", "/iam/session", "", "Cookie", cookie); w.Code != 200 || !strings.Contains(w.Body.String(), `"subjectId":"account"`) {
		t.Fatal(w.Code, w.Body.String())
	}
	if w = call(h, "POST", "/iam/logout", "", "Origin", origin, "Cookie", cookie, "X-CSRF-Token", "wrong"); w.Code != 403 || s.revoked != 0 {
		t.Fatal(w.Code, s.revoked)
	}
	if w = call(h, "POST", "/iam/logout", "", "Referer", origin+"/app", "Cookie", cookie, "X-CSRF-Token", "session-csrf"); w.Code != 204 || s.revoked != 1 {
		t.Fatal(w.Code)
	}
	if w = call(h, "GET", "/iam/session", "", "Cookie", cookie); w.Code != 401 {
		t.Fatal(w.Code)
	}
}
func TestWebBoundary(t *testing.T) {
	s := new(testIAM)
	h := NewRouter(origin, Providers{Sessions: s, Login: s})
	for _, tc := range []struct {
		m, path string
		status  int
		headers []string
	}{
		{"GET", "/iam/session", 401, nil},
		{"GET", "/iam/auth", 401, []string{"Authorization", "Bearer key", "Cookie", h.cookie(sessionCookie, "").Name + "=signed-in"}},
		{"POST", "/iam/auth", 405, nil},
		{"POST", "/iam/prelogin", 404, []string{"Origin", origin}},
		{"GET", "/iam/login/challenge", 405, nil},
		{"GET", "/iam/session", 401, []string{"Authorization", "Bearer key", "Cookie", h.cookie(sessionCookie, "").Name + "=signed-in"}},
		{"GET", "/iam/session", 401, []string{"Cookie", h.cookie(sessionCookie, "").Name + "=signed-in; " + h.cookie(sessionCookie, "").Name + "=other"}},
		{"GET", "/iam/session", 503, []string{"Cookie", h.cookie(sessionCookie, "").Name + "=offline"}},
		{"POST", "/iam/login/challenge", 403, nil},
		{"POST", "/iam/login/challenge", 403, []string{"Origin", "null", "Referer", origin + "/ok"}},
		{"POST", "/iam/login/challenge", 403, []string{"Origin", origin, "Origin", origin}},
		{"POST", "/iam/login/challenge", 403, []string{"Referer", origin + ".bad/app"}},
		{"POST", "/iam/login/challenge", 403, []string{"Origin", origin + ".bad", "X-Forwarded-Host", "crm.example.test"}},
		{"GET", "/iam/login", 405, nil},
		{"GET", "/records", 404, nil},
	} {
		w := call(h, tc.m, tc.path, "", tc.headers...)
		if w.Code != tc.status || strings.Contains(w.Body.String(), "private upstream") {
			t.Errorf("%s %s: %d %q", tc.m, tc.path, w.Code, w.Body.String())
		}
	}
	if s.prepared != 0 {
		t.Fatal(s.prepared)
	}
}
func TestWebPreflightAndMissingIAM(t *testing.T) {
	h := NewRouter(origin, Providers{})
	headers := []string{"Origin", origin, "Access-Control-Request-Method", "POST", "Access-Control-Request-Headers", "content-type, X-CSRF-Token"}
	if w := call(h, "OPTIONS", "/iam/login", "", headers...); w.Code != 204 || w.Header().Get("Access-Control-Allow-Origin") != origin || w.Header().Get("Access-Control-Allow-Credentials") != "true" {
		t.Fatal(w.Code, w.Header())
	}
	headers[1] = "https://other.test"
	if w := call(h, "OPTIONS", "/iam/login", "", headers...); w.Code != 403 || w.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatal(w.Code, w.Header())
	}
	if w := call(h, "POST", "/iam/login/challenge", "", "Origin", origin); w.Code != 503 || len(w.Result().Cookies()) != 0 {
		t.Fatal(w.Code)
	}
	if w := call(NewRouter("", Providers{}), "POST", "/iam/login/challenge", "", "Origin", origin); w.Code != 403 {
		t.Fatal(w.Code)
	}
}

func TestLoginRejectsMalformedRequestsBeforeCallingIAM(t *testing.T) {
	s := new(testIAM)
	h := NewRouter(origin, Providers{Sessions: s, Login: s})
	for _, tc := range []struct {
		body, media string
		want        int
	}{
		{`{"login":"a","password":"b"}`, "text/plain", 415},
		{`{"login":"a"}`, "application/json", 400},
		{`{"login":"a","password":"b","key":"extra"}`, "application/json", 400},
		{`{"login":"a","password":"b"} {}`, "application/json", 400},
		{`{"login":"` + strings.Repeat("x", 17<<10) + `","password":"b"}`, "application/json", 413},
	} {
		w := call(h, "POST", "/iam/login", tc.body, "Origin", origin, "Cookie", h.cookie("mpcrm-login-challenge", "").Name+"=pre", "X-CSRF-Token", "pre-csrf", "Content-Type", tc.media)
		if w.Code != tc.want || s.loggedIn != 0 {
			t.Errorf("%s: %d called=%d", tc.media, w.Code, s.loggedIn)
		}
	}
}

func TestLocalCookieScopes(t *testing.T) {
	a := NewRouter("http://localhost:3200", Providers{}).cookie(sessionCookie, "secret")
	b := NewRouter("http://localhost:3300", Providers{}).cookie(sessionCookie, "secret")
	if a.Name == b.Name || a.Secure || a.Domain != "" || !a.HttpOnly || !strings.HasPrefix(a.Name, "mpcrm-session-") {
		t.Fatal("unexpected dev cookie scope")
	}
}

func TestRecordPreflightAllowsIdempotencyKey(t *testing.T) {
	h := NewRouter(origin, Providers{RecordAPI: &recordhttp.Handler{}})
	w := call(h, "OPTIONS", "/records/Invoice", "", "Origin", origin, "Access-Control-Request-Method", "POST", "Access-Control-Request-Headers", "Idempotency-Key, Content-Type, X-CSRF-Token")
	if w.Code != 204 || !strings.Contains(strings.ToLower(w.Header().Get("Access-Control-Allow-Headers")), "idempotency-key") {
		t.Fatal(w.Code, w.Header())
	}
}

func TestRecordPreflightAllowsConditionalRead(t *testing.T) {
	h := NewRouter(origin, Providers{RecordAPI: &recordhttp.Handler{}})
	for _, path := range []string{"/records/Invoice/schema", "/records/Invoice/layouts/detail"} {
		w := call(h, "OPTIONS", path, "", "Origin", origin, "Access-Control-Request-Method", "GET", "Access-Control-Request-Headers", "If-None-Match")
		if w.Code != 204 || !strings.Contains(strings.ToLower(w.Header().Get("Access-Control-Allow-Headers")), "if-none-match") {
			t.Fatal(path, w.Code, w.Header())
		}
	}
}

func TestRecordPreflightAcceptsPreferOnlyForMemberRemoval(t *testing.T) {
	h := NewRouter(origin, Providers{RecordAPI: &recordhttp.Handler{}})
	const record = "/records/Invoice/7fe7314b-e496-45d2-8b2f-b60e445db0d1"
	const field = record + "/relations/payers"
	const member = field + "/User/03de518f-2ac5-429f-825c-4cc7c71042c0"
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{"DELETE", member, 204},
		{"PUT", member, 403},
		{"DELETE", field, 403},
		{"DELETE", record, 403},
	} {
		w := call(h, "OPTIONS", tc.path, "", "Origin", origin, "Access-Control-Request-Method", tc.method, "Access-Control-Request-Headers", "Idempotency-Key, X-CSRF-Token, prefer")
		if w.Code != tc.status || strings.Contains(strings.ToLower(w.Header().Get("Access-Control-Allow-Headers")), "prefer") != (tc.status == 204) {
			t.Errorf("%s %s: %d %v", tc.method, tc.path, w.Code, w.Header())
		}
	}
}

func TestLoginErrorFeedback(t *testing.T) {
	for _, tc := range []struct {
		err    error
		status int
		after  string
		body   string
	}{
		{iam.ErrInvalidCredential, 401, "", `{"error":"unauthorized"}`},
		{&iam.LoginRejection{RemainingAttempts: 5}, 401, "", `{"error":"unauthorized","remainingAttempts":5}`},
		{iam.ErrLoginThrottled, 429, "", `{"error":"too_many_login_attempts"}`},
		{&iam.LoginRejection{RetryAfterSeconds: 17}, 429, "17", `{"error":"too_many_login_attempts","retryAfterSeconds":17}`},
		{&iam.LoginRejection{RequiresManualReset: true}, 429, "", `{"error":"too_many_login_attempts","requiresManualReset":true}`},
	} {
		w := httptest.NewRecorder()
		loginError(w, tc.err)
		if w.Code != tc.status || w.Header().Get("Retry-After") != tc.after || strings.TrimSpace(w.Body.String()) != tc.body {
			t.Fatalf("status %d, headers %v, body %s", w.Code, w.Header(), w.Body.String())
		}
	}
}
