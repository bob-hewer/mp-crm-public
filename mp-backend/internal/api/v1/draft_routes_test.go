package v1

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type apiDrafts struct {
	recordhttp.DraftService
	called int
}

func (s *apiDrafts) Get(_ context.Context, p iam.Principal, ref records.Ref) (records.DraftView, error) {
	s.called++
	if p.KeyID != "test-key" || p.SubjectID != "owner" || ref.Object != "Project" {
		return records.DraftView{}, records.ErrForbidden
	}
	return records.DraftView{ID: ref.ID, Revision: 4, Values: map[string]any{"name": "pending"}}, nil
}
func TestDraftReadUsesBearerAuthAndCurrentRevision(t *testing.T) {
	const id = "b626c445-6a7d-4594-98de-00e47bf27728"
	const path = "/records/Project/drafts/" + id
	drafts := new(apiDrafts)
	rt := NewRecordRouter(keyDecision(iam.Principal{SubjectID: "owner", KeyID: "test-key"}, nil), &recordhttp.Handler{Drafts: drafts})
	if w := call(t, rt, "GET", path); w.Code != 401 || w.Header().Get("WWW-Authenticate") != "Bearer" || drafts.called != 0 {
		t.Fatal(w.Code, w.Body.String())
	}
	w := call(t, rt, "GET", path, "Bearer valid")
	var v records.DraftView
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(w.Body.Bytes(), &v) != nil || v.Revision != 4 || v.ID != id || drafts.called != 1 {
		t.Fatal(w.Code, w.Body.String())
	}
	if w = call(t, rt, "POST", path, "Bearer valid"); w.Code != 405 || w.Header().Get("Allow") != "GET, PATCH, DELETE" {
		t.Fatal(w.Code, w.Header())
	}
}

func (s *apiDrafts) Patch(_ context.Context, _ iam.Principal, ref records.Ref, _ int64, _ records.DraftPatch) (records.DraftView, error) {
	return records.DraftView{}, &records.FieldError{Object: ref.Object, ID: ref.ID, Field: "name", Code: "required"}
}
func TestDraftPatchPreservesFieldErrorInIntegrationEnvelope(t *testing.T) {
	const id = "b626c445-6a7d-4594-98de-00e47bf27728"
	rt := NewRecordRouter(keyDecision(iam.Principal{SubjectID: "owner", KeyID: "test-key"}, nil), &recordhttp.Handler{Drafts: new(apiDrafts)})
	r := httptest.NewRequest("PATCH", "/records/Project/drafts/"+id, strings.NewReader(`{"revision":3,"values":{"name":null}}`))
	r.Header.Set("Authorization", "Bearer valid")
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	rt.ServeHTTP(w, r)
	var problem errorResponse
	if w.Code != 400 || json.Unmarshal(w.Body.Bytes(), &problem) != nil || problem.Error.Code != "INVALID_RECORD" || len(problem.Error.Issues) != 1 || problem.Error.Issues[0].ID != id || problem.Error.Issues[0].Field != "name" || problem.Error.Issues[0].Code != "required" {
		t.Fatal(w.Code, w.Body.String())
	}
}
