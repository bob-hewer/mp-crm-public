package web

import (
	"net/http"
	"testing"
)

// Restoring an existing session does not require the future account/password service.
func TestDurableSessionsWithoutPasswordLogin(t *testing.T) {
	sessions := new(testIAM)
	h := NewRouter(origin, Providers{Sessions: sessions, Registration: new(registrationSpy)})
	existing := call(h, http.MethodGet, "/iam/auth", "", "Cookie", h.cookie(sessionCookie, "").Name+"=signed-in")
	if existing.Code != http.StatusOK {
		t.Fatal(existing.Code, existing.Body.String())
	}
	if w := call(h, http.MethodGet, "/iam/auth", ""); w.Code != http.StatusServiceUnavailable {
		t.Fatal(w.Code)
	}
	if w := call(h, http.MethodPost, "/iam/login/challenge", "", "Origin", origin); w.Code != http.StatusServiceUnavailable {
		t.Fatal(w.Code)
	}
}

func TestSessionIncidentReturnsServiceUnavailableWithoutRedirect(t *testing.T) {
	ready := false
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Ready: func() bool { return ready }})
	for _, path := range []string{"/iam/session", "/iam/auth", "/iam/register"} {
		w := call(h, "GET", path, "")
		if w.Code != http.StatusServiceUnavailable || w.Header().Get("Location") != "" || len(w.Result().Cookies()) != 0 {
			t.Fatalf("%s: status=%d", path, w.Code)
		}
	}
	ready = true
	if w := call(h, "GET", "/iam/session", ""); w.Code != http.StatusUnauthorized {
		t.Fatal(w.Code)
	}
}
