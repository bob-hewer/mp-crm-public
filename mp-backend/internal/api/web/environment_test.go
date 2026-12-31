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

type liveEnvironment struct{ *config.Settings }

func (e liveEnvironment) Save(revision string, changes []config.Change, _ EnvironmentAdmin) (string, []config.Variable, error) {
	return e.Settings.Save(revision, changes)
}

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
		{"PUT", []string{"Cookie", cookie}, 403},
		{"PUT", []string{"Cookie", cookie, "Origin", origin, "X-CSRF-Token", "session-csrf"}, 403},
		{"POST", []string{"Cookie", cookie}, 405},
	} {
		if w := call(h, tc.method, path, "", tc.headers...); w.Code != tc.want {
			t.Errorf("%s returned %d, want %d", tc.method, w.Code, tc.want)
		}
	}
}

func TestAdministratorAppliesOnlyValidatedOAuthChanges(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "server.env")
	if err := os.WriteFile(path, []byte("DB_USER=user\nDB_NAME=name\nDB_PASSWORD=database\nREDIS_PASSWORD=cache\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GOOGLE_OAUTH_CLIENT_ID", "process-id")
	t.Setenv("GOOGLE_OAUTH_CLIENT_SECRET", "original-private")
	settings, err := config.OpenSettings(path, dir)
	if err != nil {
		t.Fatal(err)
	}
	h := NewRouter(origin, Providers{
		Sessions: new(testIAM), Environment: liveEnvironment{settings},
		IsAdministrator: func(context.Context, iam.Principal) (bool, error) { return true, nil },
	})
	const endpoint = "/admin/environment"
	cookie := h.cookie(sessionCookie, "signed-in").String()
	request := func(method, token, payload string, status int) (string, string) {
		t.Helper()
		w := call(h, method, endpoint, payload, "Cookie", cookie, "Origin", origin, "X-CSRF-Token", token, "Content-Type", "application/json")
		cache := "no-store"
		if status == 200 {
			cache += ", no-transform"
		}
		if w.Code != status || w.Header().Get("Cache-Control") != cache || strings.Contains(w.Body.String(), "private") {
			t.Fatalf("unexpected status %d, cached response or leaked secret", w.Code)
		}
		return w.Header().Get("ETag"), w.Body.String()
	}
	revision, _ := request("GET", "", "", 200)
	if revision == "" {
		t.Fatal("missing revision")
	}
	batch := `{"revision":` + revision + `,"changes":[{"name":"GOOGLE_OAUTH_CLIENT_SECRET","value":"new-private"},{"name":"GOOGLE_OAUTH_CLIENT_ID","value":"updated"}]}`
	request("PUT", "wrong", batch, 403)
	request("PUT", "session-csrf", strings.Replace(batch, `"name":"GOOGLE_OAUTH_CLIENT_SECRET"`, `"name":"YANDEX_OAUTH_CLIENT_SECRET","name":"GOOGLE_OAUTH_CLIENT_SECRET"`, 1), 400)
	request("PUT", "session-csrf", strings.Replace(batch, `"value":"updated"`, `"value":"updated","reset":false`, 1), 400)
	for _, name := range []string{"HTTP_PORT", "COMPOSE_FILE", "POSTGRES_PORT"} {
		request("PUT", "session-csrf", strings.Replace(batch, "GOOGLE_OAUTH_CLIENT_ID", name, 1), 400)
	}
	_, rejected := request("PUT", "session-csrf", strings.NewReplacer("new-private", "invalid private", "updated", "bad id").Replace(batch), 400)
	var event struct {
		Diagnostic struct {
			EventID string
			Reasons []struct{ Label string }
		}
	}
	if json.Unmarshal([]byte(rejected), &event) != nil || event.Diagnostic.EventID == "" || len(event.Diagnostic.Reasons) != 2 || event.Diagnostic.Reasons[0].Label != "GOOGLE_OAUTH_CLIENT_ID" || event.Diagnostic.Reasons[1].Label != "GOOGLE_OAUTH_CLIENT_SECRET" || strings.Contains(rejected, "bad id") {
		t.Fatal("expected two safe OAuth issues")
	}
	_, problem := request("PUT", "session-csrf", strings.Replace(batch, "new-private", "invalid private", 1), 400)
	if !strings.Contains(problem, "GOOGLE_OAUTH_CLIENT_SECRET") {
		t.Fatal("missing safe field diagnostic")
	}
	_, problem = request("PUT", "session-csrf", strings.Replace(batch, `"name":"GOOGLE_OAUTH_CLIENT_ID","value":"updated"`, `"name":"WORKFLOW_HTTP_ORIGINS","value":"http://private.example.org"`, 1), 400)
	if !strings.Contains(problem, "WORKFLOW_HTTP_ORIGINS") || !strings.Contains(problem, "invalid_workflow_origins") {
		t.Fatal("missing safe origin diagnostic")
	}
	if got, _ := request("GET", "", "", 200); got != revision {
		t.Fatal("rejected origins partially applied the batch")
	}
	next, body := request("PUT", "session-csrf", batch, 200)
	if next == revision || next == "" || !strings.Contains(body, `"oauthReady":true`) || !strings.Contains(body, `"value":"updated"`) || !strings.Contains(body, `"source":"override"`) {
		t.Fatal("save must return the new redacted state")
	}
	if !strings.Contains(body, `"original":{"source":"process","value":"process-id"}`) ||
		!strings.Contains(body, `"original":{"source":"process","configured":true}`) {
		t.Fatal("a replacement must show its original source, with presence only for secrets")
	}
	request("PUT", "session-csrf", batch, 409)
	if got, current := request("GET", "", "", 200); got != next || current != body {
		t.Fatal("a conflicting write changed the active version")
	}
	request("PUT", "session-csrf", `{"revision":`+next+`,"changes":[{"name":"GOOGLE_OAUTH_CLIENT_SECRET","reset":true}]}`, 200)
	if id, secret, ready := settings.OAuth("google"); !ready || id != "updated" || secret != "original-private" {
		t.Fatal("reset must only restore the selected source")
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
		"UNRELATED": "private-value", "COMPOSE_PROJECT_NAME": "host-project", "REDIS_PUBLISH_PORT": "15379",
	} {
		t.Setenv(key, value)
	}
	for _, key := range []string{"DB_NAME", "DB_PASSWORD", "WORKFLOW_HTTP_ORIGINS"} {
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
	cfg, err := config.OpenSettings(path, dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("DB_USER", "subsequent-user")
	h := NewRouter(origin, Providers{
		Sessions: new(testIAM), Environment: liveEnvironment{cfg},
		IsAdministrator: func(context.Context, iam.Principal) (bool, error) { return true, nil },
	})
	w := call(h, "GET", "/admin/environment", "", "Cookie", h.cookie(sessionCookie, "signed-in").String())
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store, no-transform" {
		t.Fatalf("expected non-cacheable configuration, status %d", w.Code)
	}
	for _, hidden := range []string{"file-secret", "redis-secret", "OTHER", "UNRELATED", "file-private", "private-value", "subsequent-user", "file-user",
		"COMPOSE_PROJECT_NAME", "host-project", "REDIS_PUBLISH_PORT"} {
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
	for _, name := range []string{
		"HTTP_TRUSTED_PROXY", "MP_EXPRESSION_MAX_HOPS", "MAX_UPLOAD_SIZE_MIB", "SESSION_TTL_MINUTES", "SESSION_SLIDING_EXPIRATION", "MP_KANBAN_IN_REQUIRED", "MP_KANBAN_OUT_REQUIRED", "MP_KANBAN_IN_COND", "MP_KANBAN_OUT_COND", "MP_KANBAN_IN_AUTO", "MP_KANBAN_OUT_AUTO", "MP_KANBAN_TRANS",
		"LOGIN_ACCOUNT_ATTEMPTS", "LOGIN_IP_INITIAL_ATTEMPTS", "LOGIN_IP_AFTER_HOUR_ATTEMPTS", "LOGIN_IP_AFTER_DAY_ATTEMPTS",
	} {
		if rows[name]["editable"] != true || rows[name]["apply"] != "restart" {
			t.Errorf("%s should be editable through a checked CRM restart", name)
		}
	}
	for _, name := range []string{
		"HTTP_PORT", "MP_CRM_HOST", "HTTP_HOST", "HTTP_ENABLED", "XDG_RUNTIME_DIR", "XDG_STATE_HOME",
		"MPCRM_ENV_FILE", "SSL_CERT_FILE", "SSL_CERT_DIR", "STORAGE_DIR", "METADATA_DIR",
	} {
		if rows[name]["editable"] != false {
			t.Errorf("%s requires operator preparation", name)
		}
	}
	for _, name := range []string{"DB_PASSWORD", "REDIS_PASSWORD"} {
		if row := rows[name]; row["configured"] != true || row["value"] != nil || row["default"] != nil {
			t.Errorf("expected only secret presence for %s", name)
		}
	}
}
