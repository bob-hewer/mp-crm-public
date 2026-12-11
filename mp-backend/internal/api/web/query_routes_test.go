package web

import (
	"context"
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
