package web

import (
	"context"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type workflowFieldSpy struct {
	metadataSpy
	records.Repository
	add  bool
	last metadata.WorkflowFieldRequest
}

func (s *workflowFieldSpy) WorkflowFields(_ context.Context, p iam.Principal, object string) (records.WorkflowFields, error) {
	if p.SubjectID != "account" || object != "Order" {
		return records.WorkflowFields{}, records.ErrForbidden
	}
	return records.WorkflowFields{Revision: previousRevision, Add: s.add, Fields: map[string]records.FieldDescription{}}, nil
}

func (s *workflowFieldSpy) CreateWorkflowField(_ context.Context, p iam.Principal, input metadata.WorkflowFieldRequest) (string, error) {
	if p.SubjectID != "account" {
		return "", records.ErrForbidden
	}
	s.submits++
	s.last = input
	return savedRevision, nil
}

func TestBrowserWorkflowFieldCreation(t *testing.T) {
	spy := new(workflowFieldSpy)
	rt := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: spy, RecordAPI: &recordhttp.Handler{Repository: spy}})
	headers := []string{"Cookie", rt.cookie(sessionCookie, "signed-in").Name + "=signed-in", "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json"}
	const path = "/admin/workflow-fields"
	payload := `{"object":"Order","revision":"` + previousRevision + `","key":"score","type":"integer"`
	if got := call(rt, "GET", path+"?object=Order", "", headers...); got.Code != 200 {
		t.Fatal(got.Code)
	}
	if got := call(rt, "POST", path, payload+"}", headers...); got.Code != 403 {
		t.Fatal(got.Code)
	}
	spy.add = true
	if got := call(rt, "POST", path, payload+"}", headers[:4]...); got.Code != 403 {
		t.Fatal("csrf", got.Code)
	}
	for _, tail := range []string{`,"hidden":false}`, `,"publishExternal":null}`, `,"publishExternal":false,"publishExternal":true}`} {
		if got := call(rt, "POST", path, payload+tail, headers...); got.Code != 400 {
			t.Fatal("invalid field", tail, got.Code)
		}
	}
	if spy.submits != 0 {
		t.Fatal("invalid publication reached the metadata service")
	}
	if got := call(rt, "POST", path, payload+"}", headers...); got.Code != 200 || spy.last.PublishExternal {
		t.Fatal(got.Code, spy.last)
	}
	if got := call(rt, "POST", path, payload+`,"publishExternal":true}`, headers...); got.Code != 200 || !spy.last.PublishExternal {
		t.Fatal(got.Code, spy.last)
	}
}
