package web

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/iam"
)

type storageAdminSpy struct {
	storage.Administration
	config            storage.Config
	prepareErr        error
	settings          []string
	denyInTransaction bool
	inTransaction     bool
}

func (s *storageAdminSpy) Prepare(_ context.Context, c storage.Config) (storage.Config, error) {
	return c, s.prepareErr
}
func (s *storageAdminSpy) WithSettingsAccess(ctx context.Context, p iam.Principal, action string, fn func(storage.Administration) error) error {
	s.settings = append(s.settings, action)
	if p.SubjectID != "account" || s.denyInTransaction {
		return access.ErrForbidden
	}
	s.inTransaction = true
	defer func() { s.inTransaction = false }()
	return fn(s)
}
func (s *storageAdminSpy) CreateConnection(_ context.Context, name string, c storage.Config) (storage.Connection, error) {
	s.config = c
	return storage.Connection{ID: "x", Name: name, Type: c.Type, Config: c}, nil
}
func TestStorageAdminBoundariesAndSecrets(t *testing.T) {
	spy := new(storageAdminSpy)
	admin := true
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Storage: spy, CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) { return admin, nil }})
	const path = "/admin/storage/connections"
	const body = `{"name":"Reports","type":"webdav","root":"crm","options":{"url":"https://dav.example.test/storage","user":"crm","password":"secret-value"}}`
	cookie := h.cookie(sessionCookie, "signed-in").String()
	headers := []string{"Cookie", cookie, "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json"}
	for _, tc := range []struct {
		headers []string
		want    int
	}{{nil, 403}, {headers[:4], 403}, {append(append([]string{}, headers...), "Authorization", "Bearer external"), 401}, {headers, 201}} {
		w := call(h, "POST", path, body, tc.headers...)
		if w.Code != tc.want || strings.Contains(w.Body.String(), "secret-value") {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	if spy.config.Options["password"] != "secret-value" {
		t.Fatal("missing write-only input")
	}
	for _, bad := range []string{`{"primaryId":"local"}`, `{"primaryId":"local","ReplicaId":null}`, `{"primaryId":"local","replicaId":null,"replicaId":"extra"}`} {
		if w := call(h, "PUT", "/admin/storage/assignments/backups", bad, headers...); w.Code != 400 {
			t.Fatalf("invalid replacement accepted: %s (%d)", bad, w.Code)
		}
	}
	spy.prepareErr = storage.ErrUnavailable
	if w := call(h, "POST", path, body, headers...); w.Code != 503 || !strings.Contains(w.Body.String(), "provider_unavailable") {
		t.Fatal("provider preparation unavailable:", w.Code, w.Body.String())
	}
	admin = false
	if w := call(h, "POST", path, body, headers...); w.Code != 403 {
		t.Fatal(w.Code)
	}
}

func (s *storageAdminSpy) ListAssignments(context.Context) ([]storage.Assignment, error) {
	return []storage.Assignment{{Purpose: "backups", PrimaryID: "local"}}, nil
}
func (s *storageAdminSpy) ListConnections(context.Context) ([]storage.Connection, error) {
	return []storage.Connection{{ID: "local", Type: "local"}}, nil
}
func TestStorageSettingsReadAndUpdateAreAuthorizedInTransaction(t *testing.T) {
	spy := new(storageAdminSpy)
	granted := "read"
	var lookedUp string
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Storage: spy, CanAccessResource: func(_ context.Context, p iam.Principal, domain, resource, action string) (bool, error) {
		if p.SubjectID != "account" || domain != "admin" || resource != "storage" {
			t.Fatal("wrong ACL scope", domain, resource)
		}
		lookedUp = action
		return granted == action, nil
	}})
	cookie := h.cookie(sessionCookie, "signed-in").String()
	headers := []string{"Cookie", cookie, "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json"}
	for _, path := range []string{"/admin/storage/assignments", "/admin/storage/connections"} {
		spy.settings = nil
		w := call(h, "GET", path, "", headers...)
		if w.Code != 200 || lookedUp != "read" || len(spy.settings) != 1 || spy.settings[0] != "read" {
			t.Fatal("delegated read did not check both grants", w.Code, lookedUp, spy.settings)
		}
	}
	const path = "/admin/storage/connections"
	const body = `{"name":"example","type":"local"}`
	const connection = path + "/f29404a4-1b6d-4ac8-a5d5-722facb3dd25"
	for _, tt := range []struct{ method, path, body string }{
		{"POST", path, body},
		{"PUT", "/admin/storage/assignments/logs", `{"primaryId":"local","replicaId":null}`},
		{"PUT", connection + "/credentials", `{"type":"local","root":"archive"}`},
		{"DELETE", connection, ""},
	} {
		spy.settings = nil
		if w := call(h, tt.method, tt.path, tt.body, headers...); w.Code != 403 || lookedUp != "update" || len(spy.settings) != 0 {
			t.Fatal("used a read grant to write", tt.method, w.Code, lookedUp, spy.settings)
		}
	}
	// The preliminary lookup passed, but the settings grant was revoked before the database transaction.
	spy.denyInTransaction = true
	for _, tt := range []struct{ method, body, grant string }{{"GET", "", "read"}, {"POST", body, "update"}} {
		granted = tt.grant
		spy.settings = nil
		w := call(h, tt.method, path, tt.body, headers...)
		if w.Code != 403 || len(spy.settings) != 1 || spy.settings[0] != tt.grant {
			t.Fatal("failed to apply current settings ACL", tt.method, w.Code, spy.settings)
		}
	}
}

func TestStorageStatusKeepsNetworkCallsOutsideSettingsTransaction(t *testing.T) {
	spy := new(storageAdminSpy)
	calls := 0
	h := NewRouter(origin, Providers{
		Sessions: new(testIAM), Storage: spy,
		CanAccessResource: func(_ context.Context, _ iam.Principal, domain, resource, action string) (bool, error) {
			return domain == "admin" && resource == "storage" && action == "read", nil
		},
		StorageStatus: func(_ context.Context, purpose string) ([]storage.PurposeStatus, error) {
			calls++
			if purpose != "" || spy.inTransaction {
				t.Fatal("wrong probe scope")
			}
			return []storage.PurposeStatus{{Purpose: "files", Primary: &storage.ConnectionStatus{ID: "local", Type: "local", Health: "healthy", Reachable: true}}}, nil
		},
	})
	const path = "/admin/storage/status"
	cookie := h.cookie(sessionCookie, "signed-in").String()
	spy.denyInTransaction = true
	if w := call(h, "GET", path, "", "Cookie", cookie); w.Code != 403 || calls != 0 {
		t.Fatal(w.Code, calls)
	}
	spy.denyInTransaction = false
	if w := call(h, "GET", path, "", "Cookie", cookie); w.Code != 200 || calls != 1 || !strings.Contains(w.Body.String(), `"reachable":true`) {
		t.Fatal(w.Code, w.Body.String())
	}
}

func TestStorageConnectionProbeChecksReadAccessBeforeContactingProvider(t *testing.T) {
	spy := new(storageAdminSpy)
	const id = "28f38a4d-85f1-4766-974e-6c825a739c59"
	const path = "/admin/storage/connections/" + id + "/status"
	allowRead := false
	var calls []string
	h := NewRouter(origin, Providers{
		Sessions: new(testIAM), Storage: spy,
		CanAccessResource: func(_ context.Context, _ iam.Principal, domain, resource, action string) (bool, error) {
			return allowRead && domain == "admin" && resource == "storage" && action == "read", nil
		},
		StorageProbe: func(_ context.Context, target string) (bool, error) {
			if spy.inTransaction {
				t.Fatal("provider called during authorization")
			}
			calls = append(calls, target)
			return target == "local", nil
		},
	})
	cookie := h.cookie(sessionCookie, "signed-in").String()
	if w := call(h, "GET", path, "", "Cookie", cookie); w.Code != 403 || len(spy.settings) != 0 {
		t.Fatal(w.Code, spy.settings)
	}
	allowRead = true
	spy.denyInTransaction = true
	if w := call(h, "GET", path, "", "Cookie", cookie); w.Code != 403 || len(spy.settings) != 1 || spy.settings[0] != "read" {
		t.Fatal(w.Code, spy.settings)
	}
	spy.denyInTransaction = false
	if w := call(h, "GET", path+"?extra=true", "", "Cookie", cookie); w.Code != 400 || len(calls) != 0 {
		t.Fatal(w.Code, calls)
	}
	for target, reachable := range map[string]bool{id: false, "local": true} {
		w := call(h, "GET", "/admin/storage/connections/"+target+"/status", "", "Cookie", cookie)
		var result map[string]any
		if w.Code != 200 || len(calls) != 1 || calls[0] != target || json.Unmarshal(w.Body.Bytes(), &result) != nil ||
			len(result) != 2 || result["id"] != target || result["reachable"] != reachable {
			t.Fatal(w.Code, calls, w.Body.String())
		}
		calls = nil
	}
}
