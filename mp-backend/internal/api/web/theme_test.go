package web

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"

	"mpcrm/internal/core/preferences"
	"mpcrm/internal/iam"
)

type workspaceStore struct{ view preferences.Snapshot }

func (s workspaceStore) ReadPreferences(context.Context, iam.Principal, preferences.Section) (preferences.Snapshot, error) {
	return s.view, nil
}

func (s workspaceStore) SavePersonal(context.Context, iam.Principal, preferences.Section, int64, preferences.Personal) (preferences.Snapshot, error) {
	return s.view, nil
}

func (s workspaceStore) SaveDefaults(context.Context, iam.Principal, preferences.Section, preferences.Defaults) (preferences.Snapshot, error) {
	s.view.CanManage = true
	return s.view, nil
}

func TestWorkspaceActionsFollowLiveSnapshot(t *testing.T) {
	actions := map[string][]string{"jobs": {"read"}, "storage": {"read", "update"}}
	store := &workspaceStore{preferences.Snapshot{AdminActions: actions}}
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Preferences: store})
	cookie := h.cookie(sessionCookie, "").Name + "=signed-in"
	check := func(method, path, body string, want map[string][]string, admin bool) {
		t.Helper()
		w := call(h, method, path, body, "Origin", origin, "Cookie", cookie, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json")
		var view struct {
			AdminActions map[string][]string `json:"adminActions"`
			CanManage    bool                `json:"canManage"`
		}
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &view) != nil || !reflect.DeepEqual(view.AdminActions, want) || admin != view.CanManage {
			t.Fatal(method, path, w.Code, w.Body.String())
		}
	}
	check("GET", "/workspace", "", actions, false)
	check("PUT", "/workspace/preferences", `{"workspaceRevision":0,"revision":0,"values":{}}`, actions, false)
	check("PUT", "/admin/workspace", `{"formatVersion":1,"revision":0,"values":{}}`, nil, true)
	check("GET", "/theme", "", nil, false)
	store.view.AdminActions = nil
	check("GET", "/workspace", "", nil, false)
}

func TestThemeBrowserBoundary(t *testing.T) {
	h := NewRouter(origin, Providers{Sessions: new(testIAM)})
	cookie := h.cookie(sessionCookie, "").Name + "=signed-in"
	for _, path := range []string{"/theme/preferences", "/admin/theme", "/workspace/preferences", "/admin/workspace"} {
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
