package web

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"mpcrm/internal/iam"
)

type keyStoreProbe struct {
	issued, revoked int
	principal       iam.Principal
	name            string
	scopes          []string
	id              string
	err             error
}

func (s *keyStoreProbe) IssueRecordKey(_ context.Context, p iam.Principal, name string, scopes []string) (iam.RecordKeyGrant, error) {
	s.issued++
	s.principal = p
	s.name = name
	s.scopes = scopes
	return iam.RecordKeyGrant{ID: "52d77332-6194-402c-9e83-0b512ff46741", UserID: "ff11f130-738f-4e50-aa2d-ad9de15bb086", Token: "issued-token", Scopes: scopes}, s.err
}
func (s *keyStoreProbe) RevokeRecordKey(_ context.Context, p iam.Principal, id string) error {
	s.revoked++
	s.principal = p
	s.id = id
	return s.err
}

func TestBrowserAdminKeyLifecycle(t *testing.T) {
	probe := new(keyStoreProbe)
	h := NewRouter(origin, Providers{Sessions: new(testIAM), RecordKeys: probe})
	const collection = "/admin/api-keys"
	const id = "52d77332-6194-402c-9e83-0b512ff46741"
	const body = `{"name":"Accounting","scopes":["records:read"]}`
	headers := []string{"Cookie", h.cookie(sessionCookie, "signed-in").String(), "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json"}
	for _, c := range []struct{ method, path string }{
		{"POST", collection}, {"DELETE", collection + "/" + id},
	} {
		if w := call(h, c.method, c.path, body, headers[:2]...); w.Code != 403 {
			t.Fatalf("%s without origin: %d", c.method, w.Code)
		}
		if w := call(h, c.method, c.path, body, headers[:4]...); w.Code != 403 {
			t.Fatalf("%s without csrf: %d", c.method, w.Code)
		}
		if w := call(h, c.method, c.path, body, headers[2:]...); w.Code != 401 {
			t.Fatalf("%s without session: %d", c.method, w.Code)
		}
	}
	if probe.issued != 0 || probe.revoked != 0 {
		t.Fatal("untrusted request reached service")
	}
	w := call(h, http.MethodPost, collection, body, headers...)
	var g iam.RecordKeyGrant
	if w.Code != 201 || w.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(w.Body.Bytes(), &g) != nil || g.Token != "issued-token" || probe.name != "Accounting" || len(probe.scopes) != 1 || probe.principal.SubjectID != "account" {
		t.Fatal(w.Code, w.Body.String())
	}
	if w = call(h, http.MethodDelete, collection+"/"+g.ID, "", headers...); w.Code != 204 || probe.id != g.ID {
		t.Fatal(w.Code, w.Body.String())
	}
	for _, tc := range []struct {
		err    error
		status int
	}{{iam.ErrKeyForbidden, 403}, {iam.ErrInvalidKeyRequest, 400}, {iam.ErrKeyNotFound, 404}} {
		probe.err = tc.err
		w = call(h, http.MethodPost, collection, body, headers...)
		if w.Code != tc.status {
			t.Fatalf("%v: got %d", tc.err, w.Code)
		}
	}
	for _, raw := range []string{`{"name":"A","scopes":[],"userType":"user"}`, `{"name":"A"}`, `{"name":"A","scopes":null}`, `{"name":"A","scopes":[true]}`} {
		if w := call(h, http.MethodPost, collection, raw, headers...); w.Code != 400 {
			t.Fatalf("invalid input accepted: %s (%d)", raw, w.Code)
		}
	}
}
