package web

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type webDrafts struct {
	recordhttp.DraftService
	saved int
	actor iam.Principal
}

func (d *webDrafts) Save(_ context.Context, p iam.Principal, ref records.Ref, revision int64) (records.Row, error) {
	d.saved++
	d.actor = p
	if revision != 3 {
		return records.Row{}, records.ErrVersionConflict
	}
	return records.Row{ID: ref.ID, Version: 1}, nil
}

func TestDraftSaveUsesSessionOriginAndCSRF(t *testing.T) {
	drafts := new(webDrafts)
	rt := NewRouter(origin, Providers{Sessions: new(testIAM), RecordAPI: &recordhttp.Handler{Drafts: drafts}})
	path := "/records/Project/drafts/b626c445-6a7d-4594-98de-00e47bf27728/save"
	cookie := rt.cookie(sessionCookie, "signed-in").Name + "=signed-in"
	for _, tc := range []struct {
		origin, csrf string
		code         int
	}{{"https://other.invalid", "session-csrf", 403}, {origin, "bad", 403}, {origin, "session-csrf", 201}} {
		w := call(rt, "POST", path, `{"revision":3}`, "Origin", tc.origin, "Cookie", cookie, "X-CSRF-Token", tc.csrf, "Content-Type", "application/json")
		if w.Code != tc.code {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	if drafts.saved != 1 || drafts.actor.SubjectID != "account" || drafts.actor.KeyID != "" {
		t.Fatal(drafts)
	}
	w := call(rt, "DELETE", path, "", "Origin", origin, "Cookie", cookie, "X-CSRF-Token", "session-csrf")
	if w.Code != 405 || !strings.Contains(w.Header().Get("Allow"), "POST") {
		t.Fatal(w.Code, w.Header())
	}
}

func (d *webDrafts) Patch(_ context.Context, _ iam.Principal, ref records.Ref, _ int64, _ records.DraftPatch, _ ...string) (records.DraftView, error) {
	return records.DraftView{}, &records.FieldError{Object: ref.Object, ID: ref.ID, Field: "name", Code: "required"}
}
func TestDraftPatchPreservesFieldErrorInWebEnvelope(t *testing.T) {
	rt := NewRouter(origin, Providers{Sessions: new(testIAM), RecordAPI: &recordhttp.Handler{Drafts: new(webDrafts)}})
	const id = "b626c445-6a7d-4594-98de-00e47bf27728"
	cookie := rt.cookie(sessionCookie, "signed-in").Name + "=signed-in"
	w := call(rt, "PATCH", "/records/Project/drafts/"+id, `{"revision":3,"values":{"name":null}}`, "Origin", origin, "Cookie", cookie, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json")
	var problem struct {
		Error  string
		Issues []records.FieldError
	}
	if w.Code != 400 || json.Unmarshal(w.Body.Bytes(), &problem) != nil || problem.Error != "validation_failed" || len(problem.Issues) != 1 || problem.Issues[0].Severity != "error" || problem.Issues[0].ID != id || problem.Issues[0].Field != "name" || problem.Issues[0].Code != "required" {
		t.Fatal(w.Code, w.Body.String())
	}
}
