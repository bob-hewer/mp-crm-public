package web

import "testing"

func TestPushBrowserBoundary(t *testing.T) {
	h := NewRouter(origin, Providers{Sessions: new(testIAM)})
	cookie := h.cookie(sessionCookie, "").Name + "=signed-in"
	const path = "/notifications/push/subscription"
	for _, tc := range []struct{ method, path string }{
		{"PUT", path}, {"DELETE", path}, {"POST", path + "/status"},
	} {
		for _, auth := range []struct {
			want    int
			headers []string
		}{
			{401, []string{"Origin", origin}},
			{403, []string{"Origin", origin, "Cookie", cookie}},
			{403, []string{"Origin", "https://foreign.test", "Cookie", cookie, "X-CSRF-Token", "session-csrf"}},
			{401, []string{"Origin", origin, "Cookie", cookie, "Authorization", "Bearer key"}},
		} {
			if w := call(h, tc.method, tc.path, "{}", auth.headers...); w.Code != auth.want {
				t.Errorf("%s %s: %d want %d", tc.method, tc.path, w.Code, auth.want)
			}
		}
	}
	if w := call(h, "GET", "/notifications/push/config", ""); w.Code != 401 {
		t.Error(w.Code)
	}
}
