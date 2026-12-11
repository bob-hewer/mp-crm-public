package web

import (
	"context"
	"encoding/json"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type webQueryStore struct {
	records.Repository
	records.QueryRepository
	actor iam.Principal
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

func TestCompileRequiresSessionAndCSRF(t *testing.T) {
	const path = "/expressions/compile"
	rt := NewRouter(origin, Providers{Sessions: new(testIAM), RecordAPI: new(recordhttp.Handler)})
	cookie := rt.cookie(sessionCookie, "signed-in").Name + "=signed-in"
	for _, tc := range []struct {
		origin, cookie, csrf string
		code                 int
	}{
		{origin, "", "session-csrf", 401},
		{origin, cookie, "", 403},
		{"https://foreign.invalid", cookie, "session-csrf", 403},
	} {
		w := call(rt, "POST", path, `{"object":"Order","expression":"{{ {qty} }}"}`, "Origin", tc.origin, "Cookie", tc.cookie, "X-CSRF-Token", tc.csrf, "Content-Type", "application/json")
		if w.Code != tc.code {
			t.Fatal(w.Code, w.Body.String())
		}
	}
}
