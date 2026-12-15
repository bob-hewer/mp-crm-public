package web

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"strings"
	"testing"

	"mpcrm/internal/iam"
)

type registrationSpy struct {
	calls        int
	closed       bool
	identity     iam.RegistrationIdentity
	profileError error
	previewCalls int
}

func (s *registrationSpy) RegisterProfile(_ context.Context, identity iam.RegistrationIdentity, password string, key *string) error {
	s.calls++
	s.identity = identity
	if password != "test password for registration" {
		return iam.ErrInvalidRegistration
	}
	if key != nil && (*key != "mail-key" || identity.Email != "member@example.org") {
		return iam.ErrInvalidInvitation
	}
	return s.profileError
}

func (s *registrationSpy) PreviewInvitation(_ context.Context, key string) (iam.InvitationTarget, error) {
	s.previewCalls++
	switch key {
	case "mail-key":
		return iam.InvitationTarget{Email: "member@example.org"}, nil
	case "legacy":
		return iam.InvitationTarget{Login: "member"}, nil
	case "unavailable":
		return iam.InvitationTarget{}, errors.New("internal failure")
	default:
		return iam.InvitationTarget{}, iam.ErrInvalidInvitation
	}
}

func TestRegisterProfile(t *testing.T) {
	reg := new(registrationSpy)
	h := NewRouter(origin, Providers{Registration: reg})
	post := func(body string, status int, expected map[string]string) {
		t.Helper()
		w := call(h, "POST", "/iam/register", body, "Origin", origin, "Content-Type", "application/json")
		var got map[string]string
		if w.Code != status || len(w.Result().Cookies()) != 0 ||
			(status == 201 && w.Body.Len() != 0) ||
			(status != 201 && (json.Unmarshal(w.Body.Bytes(), &got) != nil || !maps.Equal(got, expected))) {
			t.Fatalf("got %d %s, expected %d %v", w.Code, w.Body.String(), status, expected)
		}
	}
	const account = `"login":"member","password":"test password for registration"`
	const profile = `"name":"Member Name","email":"member@example.org"`
	for _, tc := range []struct{ fields, missing string }{
		{`"name":"Member"`, "email"}, {`"email":"member@example.org"`, "name"},
		{`"email":null,"name":"Member"`, "email"}, {`"email":"member@example.org","name":false`, "name"},
	} {
		post("{"+account+","+tc.fields+"}", 400, map[string]string{"error": "invalid_registration", "field": tc.missing})
	}
	for _, bad := range []string{`"Name":"Member"`, `"name":"A","name":"B"`, `"role":"admin"`, `"invitationKey":null`} {
		post("{"+account+","+profile+","+bad+"}", 400, map[string]string{"error": "invalid_registration"})
	}
	if reg.calls != 0 {
		t.Fatal("malformed registration reached IAM")
	}
	body := "{" + account + "," + profile + "}"
	post(body, 201, nil)
	if reg.identity != (iam.RegistrationIdentity{Login: "member", Name: "Member Name", Email: "member@example.org"}) {
		t.Fatal(reg.identity)
	}
	invited := "{" + account + "," + profile + `,"invitationKey":"mail-key"}`
	post(invited, 201, nil)
	post(strings.Replace(invited, "member@example.org", "other@example.org", 1), 403, map[string]string{"error": "invalid_invitation"})
	for _, field := range []string{"name", "email", "login", "password"} {
		reg.profileError = &iam.RegistrationError{Field: field, Err: iam.ErrInvalidRegistration}
		post(body, 400, map[string]string{"error": "invalid_registration", "field": field})
	}
	for _, field := range []string{"login", "email"} {
		reg.profileError = &iam.RegistrationError{Field: field, Err: iam.ErrRegistrationConflict}
		post(body, 409, map[string]string{"error": "registration_conflict", "field": field})
	}
}

func TestInvitationPreview(t *testing.T) {
	const path = "/iam/invitations/preview"
	const body = `{"invitationKey":"mail-key"}`
	reg := new(registrationSpy)
	session := new(sessionProbe)
	h := NewRouter(origin, Providers{Registration: reg, Sessions: session})
	for _, tc := range []struct {
		input, origin string
		status        int
		expected      string
	}{
		{body, "https://foreign.test", 403, `{"error":"untrusted_origin"}`},
		{`{"invitationKey":"mail-key","login":"other"}`, origin, 400, `{"error":"invalid_invitation"}`},
		{`{"invitationKey":"mail-key","invitationKey":"legacy"}`, origin, 400, `{"error":"invalid_invitation"}`},
		{`{"invitationKey":null}`, origin, 400, `{"error":"invalid_invitation"}`},
		{body, origin, 200, `{"email":"member@example.org"}`},
		{`{"invitationKey":"legacy"}`, origin, 200, `{"login":"member"}`},
		{`{"invitationKey":"expired"}`, origin, 403, `{"error":"invalid_invitation"}`},
		{`{"invitationKey":"unavailable"}`, origin, 503, `{"error":"iam_unavailable"}`},
	} {
		w := call(h, "POST", path, tc.input, "Origin", tc.origin, "Content-Type", "application/json", "Cookie", h.cookie(sessionCookie, "").Name+"=signed-in")
		if w.Code != tc.status || strings.TrimSpace(w.Body.String()) != tc.expected || w.Header().Get("Cache-Control") != "no-store" || len(w.Result().Cookies()) != 0 {
			t.Errorf("got %d %s, expected %d %s", w.Code, w.Body.String(), tc.status, tc.expected)
		}
	}
	if session.reads != 0 || reg.calls != 0 || reg.previewCalls != 4 {
		t.Fatal(session.reads, reg.calls, reg.previewCalls)
	}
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
	for path, body := range map[string]string{
		"/iam/register":            `{"login":"a","password":"b"}`,
		"/iam/invitations/preview": `{"invitationKey":"mail-key"}`,
	} {
		if w := call(h, "POST", path, body, "Origin", origin, "Content-Type", "application/json"); w.Code != 503 || len(w.Result().Cookies()) != 0 {
			t.Fatal(path, w.Code)
		}
		if w := call(h, "OPTIONS", path, "", "Origin", origin, "Access-Control-Request-Method", "POST"); w.Code != 204 {
			t.Fatal(path, w.Code)
		}
		if w := call(h, "DELETE", path, ""); w.Code != 405 || !strings.Contains(w.Header().Get("Allow"), "POST") {
			t.Fatal(path, w.Code)
		}
	}
}
