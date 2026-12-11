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
