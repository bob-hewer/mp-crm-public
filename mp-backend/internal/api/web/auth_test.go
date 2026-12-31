package web

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/iam"
	"mpcrm/resources"
)

type availabilityProbe struct {
	registrationSpy
	err   error
	reads int
}

func (p *availabilityProbe) Available(context.Context) (bool, error) {
	p.reads++
	return !p.closed, p.err
}

type sessionProbe struct {
	testIAM
	reads int
}

func (p *sessionProbe) AuthenticateSession(ctx context.Context, token string) (iam.Session, error) {
	p.reads++
	switch token {
	case "no-subject":
		return iam.Session{CSRFToken: "secret"}, nil
	case "key":
		return iam.Session{Principal: iam.Principal{SubjectID: "account", KeyID: "key"}, CSRFToken: "secret"}, nil
	case "no-csrf":
		return iam.Session{Principal: iam.Principal{SubjectID: "account"}}, nil
	}
	return p.testIAM.AuthenticateSession(ctx, token)
}

func TestAuthState(t *testing.T) {
	unavailable := errors.New("private upstream error")
	for _, tc := range []struct {
		name, cookie                       string
		noSessions, noRegistration, closed bool
		regErr                             error
		sessionReads, regReads             int
		want                               string
	}{
		{name: "fresh installation", regReads: 1, want: "setup_required"},
		{name: "existing installation", closed: true, regReads: 1, want: "login_required"},
		{name: "invalidated session", cookie: "expired", closed: true, sessionReads: 1, regReads: 1, want: "login_required"},
		{name: "authenticated", cookie: "signed-in", noRegistration: true, sessionReads: 1, want: "authenticated"},
		{name: "authenticated with unavailable registration", cookie: "signed-in", regErr: unavailable, sessionReads: 1, want: "authenticated"},
		{name: "empty session provider", noSessions: true},
		{name: "session cookie without provider", cookie: "signed-in", noSessions: true},
		{name: "empty registration provider", noRegistration: true},
		{name: "session service outage", cookie: "offline", sessionReads: 1},
		{name: "registration outage", regErr: unavailable, regReads: 1},
		{name: "missing account", cookie: "no-subject", sessionReads: 1},
		{name: "key identity in session", cookie: "key", sessionReads: 1},
		{name: "missing CSRF token", cookie: "no-csrf", sessionReads: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := new(sessionProbe)
			reg := &availabilityProbe{registrationSpy: registrationSpy{closed: tc.closed}, err: tc.regErr}
			var sessions Sessions = s
			var registration Registration = reg
			if tc.noSessions {
				sessions = nil
			}
			if tc.noRegistration {
				registration = nil
			}
			h := NewRouter(origin, Providers{Sessions: sessions, Login: s, Registration: registration})
			var headers []string
			if tc.cookie != "" {
				headers = []string{"Cookie", h.cookie(sessionCookie, "").Name + "=" + tc.cookie}
			}
			w := call(h, "GET", "/iam/auth", "", headers...)
			code, want := 200, map[string]string{"state": tc.want}
			switch tc.want {
			case "authenticated":
				want["subjectId"], want["csrfToken"] = "account", "session-csrf"
			case "":
				code, want = 503, map[string]string{"error": "iam_unavailable"}
			}
			var got map[string]string
			if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != code || !maps.Equal(got, want) {
				t.Fatalf("got %d %q, want %d %v", w.Code, w.Body, code, want)
			}
			if s.reads != tc.sessionReads || reg.reads != tc.regReads {
				t.Errorf("session reads = %d, registration reads = %d", s.reads, reg.reads)
			}
			if len(w.Result().Cookies()) != 0 || w.Header().Get("Cache-Control") != "no-store" || s.prepared+s.loggedIn+s.revoked+reg.calls != 0 {
				t.Error("auth lookup changed state or allowed credential caching")
			}
		})
	}
}

func TestEntryMessagesDoNotProbeSessionOrExposePrivateStrings(t *testing.T) {
	catalog, err := metadata.Load(resources.Factory(), fstest.MapFS{
		metadata.MessageDirectory + "/en.json": {Data: []byte(`{"messages":{"auth.login":"Public","auth.signOut":"Private"}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	s := new(sessionProbe)
	reg := new(availabilityProbe)
	h := NewRouter(origin, Providers{Sessions: s, Login: s, Registration: reg, Metadata: &previewMetadata{current: catalog}})
	for _, test := range []struct{ path, cookie, state string }{
		{"/iam/entry-messages", "signed-in", ""},
		{"/iam/auth", "", "setup_required"},
	} {
		w := call(h, "GET", test.path, "", "Cookie", h.cookie(sessionCookie, "").Name+"="+test.cookie)
		var body authResponse
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || w.Code != 200 || body.State != test.state || body.SubjectID != "" || body.CSRFToken != "" || len(body.MessageOverrides) != 1 || !maps.Equal(body.MessageOverrides["en"], map[string]string{"auth.login": "Public"}) {
			t.Fatalf("%s: %d %s", test.path, w.Code, w.Body)
		}
		if s.reads != 0 || (test.state == "" && reg.reads != 0) || len(w.Result().Cookies()) != 0 || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s leaked session state or allowed caching", test.path)
		}
	}
}
