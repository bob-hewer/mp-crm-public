package recordhttp

import (
	"context"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

type taskWebRepo struct{ records.Repository }

func (taskWebRepo) TaskWorkspace(_ context.Context, _ access.Principal, q tasks.Query) (tasks.Page, error) {
	if q.Scope != "inbox" || q.Limit != 7 {
		return tasks.Page{}, records.ErrInvalid
	}
	return tasks.Page{Items: []records.Row{}}, nil
}

func (taskWebRepo) TaskPlan(_ context.Context, _ access.Principal, edits []tasks.Edit, preview bool) (tasks.Page, error) {
	if !preview || len(edits) != 1 || edits[0].Version != 2 {
		return tasks.Page{}, records.ErrInvalid
	}
	return tasks.Page{Items: []records.Row{{ID: edits[0].ID}}}, nil
}

func (taskWebRepo) TaskContext(context.Context, access.Principal, string, int64, records.Ref, bool) error {
	return nil
}

func (taskWebRepo) TaskSeen(context.Context, access.Principal, string, int64) error { return nil }

func TestTaskRoutesRequireExplicitTypedRequests(t *testing.T) {
	id := records.NewID()
	plan := `{"changes":[{"id":"` + id + `","version":2,"values":{"position":3}}]}`
	for _, tc := range []struct {
		op, body string
		valid    bool
	}{
		{"query", `{"scope":"inbox","limit":7}`, true},
		{"query", `{"scope":"inbox","limit":0}`, false},
		{"query", `{"scope":"inbox","limit":7,"owner":"self"}`, false},
		{"preview", plan, true}, {"apply", plan, false}, {"preview", `{"changes":[]}`, false},
		{"seen", `{"id":"` + id + `","version":2}`, true},
		{"context", `{"id":"` + id + `","version":2,"object":"Note","recordId":"` + records.NewID() + `","remove":false}`, true},
	} {
		path := "/tasks/" + tc.op
		route, ok := Match(path)
		if !ok || !route.BrowserOnly() || route.Methods != "POST" {
			t.Fatal(path, route)
		}
		req := httptest.NewRequest("POST", path, strings.NewReader(tc.body))
		req.Header.Set("Content-Type", "application/json")
		h := Handler{Repository: taskWebRepo{}}
		_, err := h.Execute(httptest.NewRecorder(), req, access.Principal{}, route)
		if tc.valid && err != nil || !tc.valid && !errors.Is(err, records.ErrInvalid) {
			t.Fatal(tc, err)
		}
	}
}
