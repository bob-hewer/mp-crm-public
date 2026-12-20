package web

import (
	"context"
	"encoding/json"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type delegatedRoleStore struct {
	records.Repository
	calls int
	err   error
}

func (s *delegatedRoleStore) InspectRole(_ context.Context, p iam.Principal, key string) (metadata.RoleInspection, error) {
	s.calls++
	if p.SubjectID != "account" || p.KeyID != "" || key != "general" {
		return metadata.RoleInspection{}, records.ErrInvalid
	}
	return metadata.RoleInspection{RoleID: metadata.GeneralRoleID,
		RoleView: metadata.RoleView{Revision: "revision"}, Policies: map[string]metadata.ObjectACL{},
	}, s.err
}

func TestDelegatedRoleInspectionCannotUseEditablePolicies(t *testing.T) {
	store := new(delegatedRoleStore)
	h := NewRouter(origin, Providers{
		Sessions: new(testIAM), IsAdministrator: func(context.Context, iam.Principal) (bool, error) { return false, nil },
		RecordACL: new(struct{ RecordACL }), RecordAPI: &recordhttp.Handler{Repository: store},
	})
	headers := []string{"Cookie", h.cookie(sessionCookie, "signed-in").String(), "Origin", origin,
		"X-CSRF-Token", "session-csrf", "Content-Type", "application/json"}
	const path = "/admin/acl/roles/general"
	for _, request := range []struct{ method, path string }{
		{"GET", "/admin/acl/Task"}, {"PUT", "/admin/acl/Task"}, {"PUT", path}, {"POST", path + "/copy"},
	} {
		if w := call(h, request.method, request.path, "{}", headers...); w.Code != 403 {
			t.Errorf("%s %s: %d", request.method, request.path, w.Code)
		}
	}
	if store.calls != 0 {
		t.Fatal("editable endpoint used the delegated reader")
	}
	for _, tc := range []struct {
		err  error
		want int
	}{{records.ErrForbidden, 403}, {records.ErrNotFound, 404}, {nil, 200}} {
		store.err = tc.err
		w := call(h, "GET", path, "", headers...)
		var view metadata.RoleInspection
		if w.Code != tc.want || json.Unmarshal(w.Body.Bytes(), &view) != nil ||
			tc.err != nil && view.RoleID != "" || tc.err == nil && (view.RoleID != metadata.GeneralRoleID || view.Policies == nil || view.Revision != "revision") {
			t.Fatalf("inspection %v: %d %s", tc.err, w.Code, w.Body)
		}
	}
}

func TestRoleEditorAcceptsOnlyCurrentDefinition(t *testing.T) {
	for _, raw := range []string{
		`{"revision":"r","definition":{"objects":{},"admin":{},"files":{},"deniedBookingResources":null}}`,
		`{"revision":"r","definition":{"objects":{},"admin":{},"files":{},"deniedBookingResources":{"room":true}}}`,
		`{"revision":"r","definition":{"objects":{},"admin":{},"files":{},"FormatVersion":1}}`,
		`{"revision":"r","definition":{"objects":{},"admin":{},"files":{},"RevisionVersion":1}}`,
		`{"revision":"r","definition":{"objects":{},"admin":{},"files":{},"$factoryBase":{}}}`,
		`{"revision":"r","$factoryBase":{},"definition":{"objects":{},"admin":{},"files":{}}}`,
		`{"revision":"r","revision":"r","definition":{"objects":{},"admin":{},"files":{}}}`,
		`{"definition":{"objects":{},"admin":{},"files":{}}}`,
		`{"revision":"r","definition":{"objects":{},"admin":{"crm":{"read":null}},"files":{}}}`,
		`{"revision":"r","definition":{"objects":{},"admin":{},"files":{}},"policies":null}`,
		`{"revision":"r","definition":{"objects":{},"admin":{},"files":{}},"policies":{"Task":null}}`,
		`{"revision":"r","definition":{"objects":{},"admin":{},"files":{}},"policies":{"Task":[{"action":"read","scope":"all","roleId":"id","Fields":[]}]}}`,
	} {
		var r roleDefinitionRequest
		if json.Unmarshal([]byte(raw), &r) == nil {
			t.Errorf("accepted reserved or malformed request: %s", raw)
		}
	}
	var valid roleDefinitionRequest
	if err := json.Unmarshal([]byte(`{"revision":"r","definition":{"objects":{},"admin":{},"files":{}}}`), &valid); err != nil || valid.Revision != "r" {
		t.Fatal(valid, err)
	}
}
