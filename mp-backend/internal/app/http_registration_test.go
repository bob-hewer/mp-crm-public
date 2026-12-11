package app

import (
	"net/http"
	"strings"
	"testing"

	"mpcrm/internal/config"
)

// Verify both URL mounts with the actual production wiring and no account store.
func TestRegistrationIsWebOnlyAndFailsClosedWithoutStorage(t *testing.T) {
	srv, err := openHTTP(config.Config{HTTPAddress: "127.0.0.1:0", HTTPTrustedOrigin: "https://crm.example.test"})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Shutdown(t.Context())
	for _, tc := range []struct {
		path, origin string
		want         int
	}{
		{"/api/web/iam/register", "https://crm.example.test", 503},
		{"/api/web/iam/register", "https://foreign.test", 403},
		{"/api/v1/iam/register", "https://crm.example.test", 404},
	} {
		r, err := http.NewRequestWithContext(t.Context(), "POST", "http://"+srv.Addr().String()+tc.path, strings.NewReader(`{"login":"a","password":"b"}`))
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", tc.origin)
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != tc.want || len(resp.Cookies()) != 0 {
			t.Errorf("%s: %v", tc.path, resp.Status)
		}
	}
}
