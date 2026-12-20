package web

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"mpcrm/internal/config"
	"mpcrm/internal/iam"
)

func TestEnvironmentRequiresCurrentBrowserAdministrator(t *testing.T) {
	const path = "/admin/environment"
	h := NewRouter(origin, Providers{
		Sessions: new(testIAM),
		CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) {
			return true, nil
		},
		IsAdministrator: func(context.Context, iam.Principal) (bool, error) { return false, nil },
	})
	cookie := h.cookie(sessionCookie, "signed-in").String()
	for _, tc := range []struct {
		method  string
		headers []string
		want    int
	}{
		{"GET", nil, 401},
		{"GET", []string{"Cookie", cookie, "Authorization", "Bearer external"}, 401},
		{"GET", []string{"Cookie", cookie}, 403},
		{"PUT", []string{"Cookie", cookie}, 405},
	} {
		if w := call(h, tc.method, path, "", tc.headers...); w.Code != tc.want {
			t.Errorf("%s returned %d, want %d", tc.method, w.Code, tc.want)
		}
	}
}

func TestAdministratorReadsOnlySupportedStartupValues(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "server.env")
	if err := os.WriteFile(path, []byte("DB_USER=file-user\nDB_NAME=crm\nDB_PASSWORD=file-secret\nOTHER=file-private\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for key, value := range map[string]string{
		"DB_USER": "startup-user", "REDIS_PASSWORD": "redis-secret",
		"HTTP_ENABLED": "true", "HTTP_TRUSTED_ORIGIN": "https://CRM.example.com:443",
		"UNRELATED": "private-value",
	} {
		t.Setenv(key, value)
	}
	for _, key := range []string{"DB_NAME", "DB_PASSWORD", "WORKFLOW_HTTP_ORIGINS"} {
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
	cfg, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("DB_USER", "subsequent-user")
	h := NewRouter(origin, Providers{
		Sessions: new(testIAM), Environment: cfg.Environment(dir),
		IsAdministrator: func(context.Context, iam.Principal) (bool, error) { return true, nil },
	})
	w := call(h, "GET", "/admin/environment", "", "Cookie", h.cookie(sessionCookie, "signed-in").String())
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("expected non-cacheable configuration, status %d", w.Code)
	}
	for _, hidden := range []string{"file-secret", "redis-secret", "OTHER", "UNRELATED", "file-private", "private-value", "subsequent-user", "file-user"} {
		if strings.Contains(w.Body.String(), hidden) {
			t.Fatal("exposed a private or inactive setting")
		}
	}
	var body []map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	rows := map[string]map[string]any{}
	for _, row := range body {
		name := row["name"].(string)
		if rows[name] != nil {
			t.Errorf("duplicate %s", name)
		}
		rows[name] = row
		if pending, ok := row["pending"]; !ok || pending != nil {
			t.Errorf("%s has no staged change", name)
		}
	}
	for name, expected := range map[string][2]string{
		"DB_USER": {"process", "startup-user"}, "DB_NAME": {"file", "crm"},
		"WORKFLOW_HTTP_ORIGINS": {"default", ""}, "HTTP_TRUSTED_ORIGIN": {"process", "https://crm.example.com"},
	} {
		if rows[name]["source"] != expected[0] || rows[name]["value"] != expected[1] {
			t.Errorf("wrong effective source or value for %s", name)
		}
	}
	for _, name := range []string{"DB_PASSWORD", "REDIS_PASSWORD"} {
		if row := rows[name]; row["configured"] != true || row["value"] != nil || row["default"] != nil {
			t.Errorf("expected only secret presence for %s", name)
		}
	}
}
