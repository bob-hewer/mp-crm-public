package web

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type webQueryStore struct {
	records.Repository
	records.QueryRepository
	records.TrashRepository
	actor iam.Principal
}

func (s *webQueryStore) TrashSummary(_ context.Context, p iam.Principal) (records.TrashSummary, error) {
	s.actor = p
	return records.TrashSummary{Items: []records.TrashCount{{Object: "Task", Total: 3}}}, nil
}

func TestTrashSummaryRequiresBrowserSession(t *testing.T) {
	const path = "/trash"
	route, ok := recordhttp.Match(path)
	if !ok || !route.BrowserOnly() || route.Methods != "GET" {
		t.Fatal("trash summary must be browser-only", route)
	}
	store := new(webQueryStore)
	rt := NewRouter(origin, Providers{Sessions: new(testIAM), RecordAPI: &recordhttp.Handler{Repository: store}})
	cookie := rt.cookie(sessionCookie, "signed-in").Name + "=signed-in"
	if w := call(rt, "GET", path, ""); w.Code != 401 {
		t.Fatal(w.Code, w.Body.String())
	}
	for _, tc := range []struct{ path, body string }{{path + "?object=Task", ""}, {path, "{}"}} {
		if w := call(rt, "GET", tc.path, tc.body, "Cookie", cookie); w.Code != 400 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	if store.actor.SubjectID != "" {
		t.Fatal("invalid request reached the repository")
	}
	w := call(rt, "GET", path, "", "Cookie", cookie)
	var summary records.TrashSummary
	if w.Code != 200 || store.actor.SubjectID != "account" || w.Header().Get("Cache-Control") != "no-store" ||
		json.Unmarshal(w.Body.Bytes(), &summary) != nil || len(summary.Items) != 1 || summary.Items[0] != (records.TrashCount{Object: "Task", Total: 3}) {
		t.Fatal(w.Code, w.Body.String())
	}
}

func (s *webQueryStore) Search(_ context.Context, p iam.Principal, q records.Search) (records.SearchPage, error) {
	s.actor = p
	if q.Search != "example" || q.Limit != 5 {
		return records.SearchPage{}, records.ErrInvalid
	}
	return records.SearchPage{Items: []records.SearchItem{}}, nil
}

func TestSearchRequiresSessionAndCSRF(t *testing.T) {
	store := new(webQueryStore)
	rt := NewRouter(origin, Providers{Sessions: new(testIAM), RecordAPI: &recordhttp.Handler{Repository: store}})
	cookie := rt.cookie(sessionCookie, "signed-in").Name + "=signed-in"
	for _, tc := range []struct {
		csrf string
		code int
	}{{"bad", 403}, {"session-csrf", 200}} {
		w := call(rt, "POST", "/search", `{"search":"example","limit":5}`, "Origin", origin, "Cookie", cookie, "X-CSRF-Token", tc.csrf, "Content-Type", "application/json")
		if w.Code != tc.code || (tc.code == 403 && store.actor.SubjectID != "") {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	if store.actor.SubjectID != "account" || store.actor.KeyID != "" {
		t.Fatal(store.actor)
	}
}

func (s *webQueryStore) SearchSnapshot(_ context.Context, p iam.Principal, q records.Search, emit func(records.SearchItem) error) error {
	s.actor = p
	if q.Group != "snapshot" || q.IncludeAvatar == nil || *q.IncludeAvatar || q.IncludeCover {
		return records.ErrInvalid
	}
	if q.Tag == "empty" {
		return nil
	}
	for i := range 301 {
		item := records.SearchItem{Object: "Invoice", Row: records.Row{
			ID: records.NewID(), Version: 1, Values: map[string]any{"name": strings.Repeat("x", 400)},
		}}
		if i == 300 {
			item.Object = "Task"
		}
		if err := emit(item); err != nil {
			return err
		}
	}
	if q.Tag == "failed" {
		return records.ErrUnavailable
	}
	return nil
}

func TestBrowserSearchSnapshot(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("TMPDIR", dir)
	store := new(webQueryStore)
	rt := NewRouter(origin, Providers{Sessions: new(testIAM), RecordAPI: &recordhttp.Handler{Repository: store}})
	cookie := rt.cookie(sessionCookie, "signed-in").Name + "=signed-in"
	lookup := func(tag string, csrf string) *httptest.ResponseRecorder {
		return call(rt, "POST", "/search", `{"group":"snapshot","tag":"`+tag+`","includeAvatar":false,"includeCover":false}`,
			"Origin", origin, "Cookie", cookie, "X-CSRF-Token", csrf, "Content-Type", "application/json")
	}
	if w := lookup("client", "bad"); w.Code != 403 || store.actor.SubjectID != "" {
		t.Fatal("missing CSRF barrier", w.Code)
	}
	for tag, counts := range map[string]records.SearchTotals{"empty": {}, "client": {Records: 300, Tasks: 1}} {
		w := lookup(tag, "session-csrf")
		var page records.SearchPage
		if w.Code != 200 || store.actor.SubjectID != "account" || w.Header().Get("Cache-Control") != "no-store" ||
			w.Header().Get("Content-Length") != strconv.Itoa(w.Body.Len()) || json.Unmarshal(w.Body.Bytes(), &page) != nil ||
			page.Totals == nil || *page.Totals != counts || page.Items == nil || int64(len(page.Items)) != counts.Records+counts.Tasks {
			t.Fatal("incomplete snapshot", tag, w.Code, len(page.Items), page.Totals)
		}
	}
	if w := lookup("failed", "session-csrf"); w.Code != 503 || strings.Contains(w.Body.String(), "Invoice") {
		t.Fatal("failed transaction returned partial results", w.Code)
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
		t.Fatal("snapshot files left after response", files, err)
	}
}

func TestExpressionFunctionsUseSession(t *testing.T) {
	const path = "/expressions/functions"
	rt := NewRouter(origin, Providers{Sessions: new(testIAM), RecordAPI: new(recordhttp.Handler)})
	cookie := rt.cookie(sessionCookie, "signed-in").Name + "=signed-in"
	if w := call(rt, "GET", path, ""); w.Code != 401 {
		t.Fatal(w.Code, w.Body.String())
	}
	if w := call(rt, "GET", path, "", "Cookie", cookie, "Authorization", "Bearer key"); w.Code != 401 {
		t.Fatal(w.Code, w.Body.String())
	}
	w := call(rt, "GET", path, "", "Cookie", cookie)
	var catalog struct{ Functions []struct{ Name string } }
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(w.Body.Bytes(), &catalog) != nil || len(catalog.Functions) == 0 {
		t.Fatal(w.Code, w.Body.String())
	}
	for _, tc := range []struct{ path, body string }{{path + "?object=Tag", ""}, {path, "{}"}} {
		if w := call(rt, "GET", tc.path, tc.body, "Cookie", cookie); w.Code != 400 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
}
