package web

import "testing"

func TestThemeBrowserBoundary(t *testing.T) {
	h := NewRouter(origin, Providers{Sessions: new(testIAM)})
	cookie := h.cookie(sessionCookie, "").Name + "=signed-in"
	for _, path := range []string{"/theme/preferences", "/admin/theme"} {
		for _, tc := range []struct {
			status  int
			headers []string
		}{
			{401, []string{"Origin", origin}},
			{403, []string{"Cookie", cookie, "Origin", origin}},
			{403, []string{"Cookie", cookie, "Origin", "https://untrusted.example", "X-CSRF-Token", "session-csrf"}},
			{401, []string{"Origin", origin, "Cookie", cookie, "Authorization", "Bearer key"}},
		} {
			if w := call(h, "PUT", path, "{}", tc.headers...); w.Code != tc.status {
				t.Fatalf("%s: %d want %d", path, w.Code, tc.status)
			}
		}
	}
	if w := call(h, "GET", "/theme", ""); w.Code != 401 {
		t.Fatal(w.Code)
	}
}
