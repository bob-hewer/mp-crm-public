package web

import (
	"context"
	"strings"
	"testing"

	"mpcrm/internal/iam"
)

type registrationSpy struct {
	calls  int
	closed bool
}

func (s *registrationSpy) Available(context.Context) (bool, error) { return !s.closed, nil }
func (s *registrationSpy) Register(_ context.Context, login, password string, key *string) error {
	s.calls++
	if login != "a" || password != "b" {
		return iam.ErrInvalidRegistration
	}
	if key != nil && *key != "invitation" {
		return iam.ErrInvalidInvitation
	}
	if s.closed && key == nil {
		return iam.ErrInvitationRequired
	}
	s.closed = true
	return nil
}
func TestRegistrationResource(t *testing.T) {
	reg := new(registrationSpy)
	h := NewRouter(origin, Providers{Registration: reg})
	status := func(want string) {
		t.Helper()
		w := call(h, "GET", "/iam/register", "")
		if w.Code != 200 || !strings.Contains(w.Body.String(), want) || len(w.Result().Cookies()) != 0 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	post := func(body, media, ref string) (int, string) {
		w := call(h, "POST", "/iam/register", body, "Origin", ref, "Content-Type", media, "Cookie", "ignored=existing-session")
		if len(w.Result().Cookies()) != 0 {
			t.Fatal("registration must not sign in the browser")
		}
		return w.Code, w.Body.String()
	}
	const data = `{"login":"a","password":"b"}`
	// Submit directly, without cookies, a preflight operation or an earlier GET.
	for _, tc := range []struct {
		body, media, origin string
		code                int
	}{
		{data, "application/json", "https://foreign.test", 403}, {data, "application/json", "null", 403}, {data, "text/plain", origin, 415},
		{`{"login":"a","password":"b","role":"admin"}`, "application/json", origin, 400},
		{`{"login":"a","password":"b","invitationKey":null}`, "application/json", origin, 400},
	} {
		if code, _ := post(tc.body, tc.media, tc.origin); code != tc.code || reg.calls != 0 {
			t.Fatal(code, reg.calls)
		}
	}
	if w := call(h, "POST", "/iam/register", data, "Origin", origin, "Authorization", "Bearer key"); w.Code != 401 {
		t.Fatal(w.Code)
	}
	status(`"firstAdminAvailable":true`)
	w := call(h, "POST", "/iam/register", data, "Origin", origin, "Content-Type", "application/json")
	if w.Code != 201 || reg.calls != 1 || len(w.Result().Cookies()) != 0 {
		t.Fatal(w.Code, reg.calls)
	}
	status(`"firstAdminAvailable":false`)
	for _, tc := range []struct {
		data      string
		code      int
		errorCode string
	}{{data, 403, "invitation_required"}, {`{"login":"a","password":"b","invitationKey":"bad"}`, 403, "invalid_invitation"}, {`{"login":"a","password":"b","invitationKey":"invitation"}`, 201, ""}} {
		if code, body := post(tc.data, "application/json", origin); code != tc.code || !strings.Contains(body, tc.errorCode) {
			t.Fatal(code, body)
		}
	}
}
func TestUnavailableRegistrationAndPreflight(t *testing.T) {
	h := NewRouter(origin, Providers{})
	if w := call(h, "POST", "/iam/register", `{"login":"a","password":"b"}`, "Origin", origin, "Content-Type", "application/json"); w.Code != 503 || len(w.Result().Cookies()) != 0 {
		t.Fatal(w.Code)
	}
	if w := call(h, "OPTIONS", "/iam/register", "", "Origin", origin, "Access-Control-Request-Method", "POST"); w.Code != 204 {
		t.Fatal(w.Code)
	}
	if w := call(h, "DELETE", "/iam/register", ""); w.Code != 405 || !strings.Contains(w.Header().Get("Allow"), "POST") {
		t.Fatal(w.Code)
	}
}
