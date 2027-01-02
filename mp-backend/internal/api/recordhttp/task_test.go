package recordhttp

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

type taskWebRepo struct{ records.Repository }

func (taskWebRepo) TaskWorkspace(_ context.Context, _ access.Principal, q tasks.Query) (tasks.Page, error) {
	if q.Scope != "inbox" || q.Limit != 7 {
		return tasks.Page{}, records.ErrInvalid
	}
	page := tasks.Page{Items: []records.Row{}}
	if q.IncludeTotal {
		page.Total = new(int64)
	}
	return page, nil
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

func (taskWebRepo) TaskContexts(context.Context, access.Principal, string, int) (tasks.ContextPage, error) {
	return tasks.ContextPage{Items: []tasks.Context{}}, nil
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
		{"query", `{"scope":"inbox","limit":7,"fields":["parentTask","status"],"treeSections":true}`, true},
		{"query", `{"scope":"inbox","limit":7,"treeSections":"true"}`, false},
		{"query", `{"scope":"inbox","limit":7,"treeSections":true,"groupBy":"status"}`, false},
		{"query", `{"scope":"inbox","limit":7,"groupBy":"status","column":"open","offset":7}`, true},
		{"query", `{"scope":"inbox","limit":7,"groupBy":"start","timeZone":"Europe/Berlin"}`, true},
		{"query", `{"scope":"inbox","limit":7,"groupBy":"start","timeZone":"Local"}`, false},
		{"query", `{"scope":"inbox","limit":7,"groupBy":"assignee","offset":7}`, false},
		{"query", `{"scope":"inbox","limit":7,"column":"open"}`, false},
		{"query", `{"scope":"inbox","limit":7,"groupBy":"status","column":42}`, false},
		{"query", `{"scope":"inbox","limit":7,"groupBy":"status","measure":{"op":"sum","field":"position"}}`, true},
		{"query", `{"scope":"inbox","limit":7,"groupBy":"status","measure":{"op":"count"}}`, false},
		{"query", `{"scope":"inbox","limit":7,"measure":{"op":"sum","field":"position"}}`, false},
		{"query", `{"scope":"inbox","limit":7,"groupBy":"status","measure":{"op":"other","field":"position"}}`, false},
		{"query", `{"scope":"inbox","limit":7,"includeAvatar":false,"includeCover":true}`, true},
		{"query", `{"scope":"inbox","limit":7,"includeAvatar":null}`, false},
		{"query", `{"scope":"inbox","limit":7,"includeCover":"true"}`, false},
		{"query", `{"scope":"inbox","limit":0}`, false},
		{"query", `{"scope":"inbox","limit":7,"owner":"self"}`, false},
		{"query", `{"scope":"inbox","limit":7,"includeTotal":null}`, false},
		{"query", `{"scope":"inbox","limit":7,"includeTotal":1}`, false},
		{"query", `{"scope":"inbox","limit":7,"includeTotal":"true"}`, false},
		{"preview", plan, true}, {"apply", plan, false}, {"preview", `{"changes":[]}`, false},
		{"seen", `{"id":"` + id + `","version":2}`, true},
		{"contexts", `{"id":"` + id + `"}`, true},
		{"contexts", `{"id":"` + id + `","offset":25}`, true},
		{"contexts", `{"id":"` + id + `","offset":null}`, false},
		{"contexts", `{"id":"` + id + `","offset":-1}`, false},
		{"contexts", `{"id":"` + id + `","extra":true}`, false},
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

func TestTaskQueryPeriods(t *testing.T) {
	now := time.Date(2026, 3, 25, 12, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		start, from, to string
	}{
		{"monday", "2026-03-22T23:00:00Z", "2026-03-29T22:00:00Z"},
		{"sunday", "2026-03-21T23:00:00Z", "2026-03-28T23:00:00Z"},
		{"today", "2026-03-24T23:00:00Z", "2026-03-31T22:00:00Z"},
	} {
		q, err := decodeTaskQuery(map[string]any{"scope": "week", "weekStart": tc.start, "timeZone": "Europe/Berlin", "boardId": "none"})
		if err != nil || q.BoardID != "none" {
			t.Fatal(q, err)
		}
		from, to, err := q.Window(now)
		if err != nil || from.UTC().Format(time.RFC3339) != tc.from || to.UTC().Format(time.RFC3339) != tc.to {
			t.Fatal("wrong week boundaries", tc.start, from, to, err)
		}
	}
	if _, err := decodeTaskQuery(map[string]any{"scope": "crm", "object": "Order", "excludeRoots": true, "filter": map[string]any{"field": "start", "op": "isNull"}}); err != nil {
		t.Fatal(err)
	}
	const first, last = "2026-03-28T23:00:00Z", "2026-03-29T22:00:00Z"
	q, err := decodeTaskQuery(map[string]any{"scope": "crm", "object": "Order", "excludeRoots": true, "from": first, "to": last,
		"fields": []any{"start", "end"}, "relatedFields": []any{"list.name"}})
	if err != nil || !q.ExcludeRoots || q.From != first || q.To != last || len(q.Fields) != 2 || q.Fields[0] != "start" || q.Fields[1] != "end" ||
		len(q.RelatedFields) != 1 || q.RelatedFields[0] != "list.name" {
		t.Fatal(q, err)
	}
	for _, body := range []map[string]any{
		{"scope": "crm", "object": "Order", "excludeRoots": true},
		{"scope": "crm", "object": "Order", "excludeRoots": true, "filter": map[string]any{"field": "end", "op": "isNull"}},
		{"scope": "mine", "fields": nil}, {"scope": "mine", "fields": []any{true}},
		{"scope": "all", "filter": nil}, {"scope": "all", "filter": false},
		{"scope": "all", "search": nil}, {"scope": "all", "search": "  "},
		{"scope": "all", "relatedFields": nil}, {"scope": "all", "relatedFields": []any{"name"}},
		{"scope": "all", "relatedFields": []any{"list.name", "list.name"}},
		{"scope": "all", "from": first}, {"scope": "all", "from": last, "to": first},
		{"scope": "board", "id": records.NewID(), "boardId": "none"},
		{"scope": "today", "timeZone": "Local"}, {"scope": "today", "weekStart": "today"},
		{"scope": "week", "weekStart": "friday"}, {"scope": "week", "timeZone": "Etc/Unknown"},
		{"scope": "week", "from": first, "to": last}, {"scope": "mine", "boardId": "invalid"},
	} {
		if _, err := decodeTaskQuery(body); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("accepted invalid task scope", err)
		}
	}
}

func TestDeadlineWeekKeepsTheTaskScope(t *testing.T) {
	for _, scope := range []string{"mine", "today", "week"} {
		q, err := decodeTaskQuery(map[string]any{
			"scope": scope, "deadlineWeek": true, "weekStart": "sunday", "timeZone": "America/Los_Angeles",
		})
		if err != nil || q.Scope != scope {
			t.Fatalf("deadline week in %s: %v, %v", scope, q, err)
		}
	}
	for _, body := range []map[string]any{
		{"scope": "mine", "deadlineWeek": true, "weekStart": "friday"},
		{"scope": "today", "deadlineWeek": true, "timeZone": "Local"},
		{"scope": "mine", "deadlineWeek": "true"},
		{"scope": "mine", "deadlineWeek": false, "weekStart": "today"},
	} {
		if _, err := decodeTaskQuery(body); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("accepted invalid deadline query", body, err)
		}
	}
}

func TestTaskQueryOptionalTotal(t *testing.T) {
	h := Handler{Repository: taskWebRepo{}}
	route, _ := Match("/tasks/query")
	for _, tc := range []struct{ body, want string }{
		{`{"scope":"inbox","limit":7}`, `{"items":[]}`},
		{`{"scope":"inbox","limit":7,"includeTotal":false}`, `{"items":[]}`},
		{`{"scope":"inbox","limit":7,"includeTotal":true}`, `{"items":[],"total":0}`},
	} {
		req := httptest.NewRequest("POST", "/tasks/query", strings.NewReader(tc.body))
		req.Header.Set("Content-Type", "application/json")
		res, err := h.Execute(httptest.NewRecorder(), req, access.Principal{}, route)
		if err != nil || res.Status != 200 {
			t.Fatal(tc.body, res.Status, err)
		}
		raw, err := json.Marshal(res.Body)
		if err != nil || string(raw) != tc.want {
			t.Errorf("%s returned %s, want %s: %v", tc.body, raw, tc.want, err)
		}
	}
}

func TestNamedBoardSort(t *testing.T) {
	query := func(sort []any) tasks.Query {
		t.Helper()
		q, err := decodeTaskQuery(map[string]any{"scope": "all", "boardId": records.NewID(), "groupBy": "stage", "sort": sort})
		if err != nil {
			t.Fatal(err)
		}
		return q
	}
	if q := query([]any{}); q.Sort == nil {
		t.Fatal("explicit empty sort must not fall back to manual positions")
	}
	q := query([]any{map[string]any{"field": "name", "desc": true}})
	if len(q.Sort) != 1 || q.Sort[0].Field != "name" || !q.Sort[0].Desc {
		t.Fatal(q.Sort)
	}
	if _, err := decodeTaskQuery(map[string]any{"scope": "all", "sort": []any{}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("ordinary task lists keep their position order", err)
	}
}
