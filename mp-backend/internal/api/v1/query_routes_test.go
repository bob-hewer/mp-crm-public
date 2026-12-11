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

type apiQueryStore struct {
	records.Repository
	records.QueryRepository
	actor iam.Principal
}

func (s *apiQueryStore) Query(_ context.Context, p iam.Principal, object string, q records.Query) (records.QueryPage, error) {
	s.actor = p
	if object != "Invoice" || !q.CountOnly {
		return records.QueryPage{}, records.ErrInvalid
	}
	total := int64(7)
	return records.QueryPage{Items: []records.Row{}, Total: &total}, nil
}

func TestQueryUsesBearerAndJSONByDefault(t *testing.T) {
	store := new(apiQueryStore)
	rt := NewRecordRouter(keyDecision(iam.Principal{SubjectID: "owner", KeyID: "key"}, nil), &recordhttp.Handler{Repository: store})
	const path = "/records/Invoice/query"
	if w := call(t, rt, "POST", path); w.Code != 401 || store.actor.SubjectID != "" {
		t.Fatal(w.Code, w.Body.String())
	}
	r := httptest.NewRequest("POST", path, strings.NewReader(`{"countOnly":true}`))
	r.Header.Set("Authorization", "Bearer valid")
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	rt.ServeHTTP(w, r)
	var page records.QueryPage
	if w.Code != 200 || store.actor.KeyID != "key" || store.actor.SubjectID != "owner" || json.Unmarshal(w.Body.Bytes(), &page) != nil || page.Total == nil || *page.Total != 7 {
		t.Fatal(w.Code, w.Body.String(), store.actor)
	}
}
