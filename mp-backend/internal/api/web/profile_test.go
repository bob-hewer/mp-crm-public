package web

import (
	"context"
	"encoding/json"
	"net/url"
	"testing"
	"time"

	"mpcrm/internal/iam"
)

type testProfiles struct {
	profile     iam.Profile
	invitations int
}

func (s *testProfiles) Profile(context.Context, iam.Principal) (iam.Profile, error) {
	return s.profile, nil
}
func (s *testProfiles) UpdateProfile(_ context.Context, p iam.Principal, c iam.ProfileChange) (iam.Profile, error) {
	name, err := c.DisplayName()
	if p.SubjectID != s.profile.SubjectID || err != nil {
		return iam.Profile{}, iam.ErrInvalidProfile
	}
	s.profile.Name = name
	s.profile.Version++
	return s.profile, nil
}
func (s *testProfiles) IssueInvitation(_ context.Context, p iam.Principal, login string, expires time.Time) (string, error) {
	if p.SubjectID != "account" || (login != "newmember" && login != "member@example.org") || time.Until(expires) > iam.InvitationLifetime || time.Until(expires) < iam.InvitationLifetime-time.Minute {
		return "", iam.ErrInvalidInvitation
	}
	s.invitations++
	return "a+b", nil
}

func TestProfileAndInvitationBoundary(t *testing.T) {
	store := &testProfiles{profile: iam.Profile{Name: "Original", SubjectID: "account", Login: "mainaccount", Version: 1}}
	admin := false
	rt := NewRouter(origin, Providers{Profile: store, Invitations: store, Sessions: new(testIAM), IsAdministrator: func(context.Context, iam.Principal) (bool, error) { return admin, nil }})
	headers := []string{"Content-Type", "application/json", "Origin", origin, "Cookie", rt.cookie(sessionCookie, "signed-in").Name + "=signed-in", "X-CSRF-Token", "session-csrf"}
	const invite = "/admin/iam/invitations"
	const request = `{"login":"NewMember"}`
	if w := call(rt, "GET", "/profile", ""); w.Code != 401 {
		t.Fatal(w.Code)
	}
	if w := call(rt, "GET", "/profile", "", "Cookie", headers[5], "Authorization", "Bearer key"); w.Code != 401 {
		t.Fatal(w.Code)
	}
	for _, tc := range []struct{ method, path, body string }{{"POST", invite, request}, {"PUT", "/profile", `{"name":"Changed","version":1}`}} {
		if w := call(rt, tc.method, tc.path, tc.body, headers[:6]...); w.Code != 403 {
			t.Error(w.Code)
		}
	}
	for _, raw := range []string{`{"name":"A","version":1,"subjectId":"other"}`, `{"name":"A","name":"B","version":1}`, `{"Name":"Changed","version":1}`, `{"version":1,"name":null}`, `{"name":"A","version":"1"}`, `{"name":"A","version":1.5}`} {
		if w := call(rt, "PUT", "/profile", raw, headers...); w.Code != 400 {
			t.Error(raw, w.Code)
		}
	}
	if store.profile.Version != 1 {
		t.Error("unexpected mutation")
	}
	if w := call(rt, "POST", invite, request, headers...); w.Code != 403 {
		t.Fatal(w.Code)
	}
	admin = true
	for _, raw := range []string{`{"login":"short"}`, `{"login":"newmember","role":"admin"}`, `{"login":"newmember","expiresAt":"later"}`, `{"login":"newmember","Login":"other"}`} {
		if w := call(rt, "POST", invite, raw, headers...); w.Code != 400 {
			t.Error(raw, w.Code)
		}
	}
	w := call(rt, "POST", invite, request, headers...)
	var response invitationResponse
	if w.Code != 201 || w.Header().Get("Cache-Control") != "no-store" || store.invitations != 1 || json.Unmarshal(w.Body.Bytes(), &response) != nil || response.URL != origin+"/register#invitationKey="+url.QueryEscape("a+b") {
		t.Error(w.Code, w.Body.String())
	}
	w = call(rt, "POST", invite, `{"login":"Member@Example.org"}`, headers...)
	if w.Code != 201 || store.invitations != 2 || json.Unmarshal(w.Body.Bytes(), &response) != nil || response.Login != "member@example.org" {
		t.Error(w.Code, w.Body.String())
	}
}

func TestProfileEmailIsOptionalAndReadOnly(t *testing.T) {
	store := &testProfiles{profile: iam.Profile{Name: "Original", SubjectID: "account", Login: "member", Version: 1}}
	rt := NewRouter(origin, Providers{Profile: store, Sessions: new(testIAM)})
	headers := []string{"Content-Type", "application/json", "Origin", origin, "Cookie", rt.cookie(sessionCookie, "signed-in").Name + "=signed-in", "X-CSRF-Token", "session-csrf"}
	get := call(rt, "GET", "/profile", "", headers...)
	var legacy map[string]any
	if get.Code != 200 || json.Unmarshal(get.Body.Bytes(), &legacy) != nil {
		t.Fatal(get.Code, get.Body.String())
	}
	if _, present := legacy["email"]; present {
		t.Fatal("email should be omitted for an account without it")
	}
	store.profile.Email = "member@example.org"
	if w := call(rt, "PUT", "/profile", `{"name":"Changed","version":1,"email":"other@example.org"}`, headers...); w.Code != 400 {
		t.Fatal(w.Code, w.Body.String())
	}
	for _, tc := range []struct{ method, body, name string }{
		{"GET", "", "Original"},
		{"PUT", `{"name":"Changed","version":1}`, "Changed"},
	} {
		w := call(rt, tc.method, "/profile", tc.body, headers...)
		var profile iam.Profile
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &profile) != nil || profile.Name != tc.name || profile.Login != "member" || profile.Email != "member@example.org" {
			t.Error(w.Code, w.Body.String())
		}
	}
}
