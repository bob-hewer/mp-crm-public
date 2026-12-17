package v1

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type publicTagStore struct {
	records.Repository
	catalog records.TagCatalog
	actor   iam.Principal
}

func (s *publicTagStore) TagCatalog(_ context.Context, p iam.Principal) (records.TagCatalog, error) {
	s.actor = p
	return s.catalog, nil
}

func TestPublicTagCatalog(t *testing.T) {
	store := new(publicTagStore)
	router := func(scope string) http.Handler {
		keys := keyDecision(iam.Principal{SubjectID: "owner", KeyID: "key", KeyScopes: []string{scope}}, nil)
		return NewRecordRouter(keys, &recordhttp.Handler{Repository: store})
	}
	h := router(iam.RecordReadScope)
	if w := call(t, h, "GET", "/tags"); w.Code != 401 {
		t.Fatal(w.Code, w.Body.String())
	}
	for _, method := range []string{"POST", "PUT", "PATCH", "DELETE"} {
		if w := call(t, h, method, "/tags", "Bearer valid"); w.Code != 405 || w.Header().Get("Allow") != "GET" {
			t.Fatal(method, w.Code, w.Header())
		}
	}
	if w := call(t, router(iam.RecordWriteScope), "GET", "/tags", "Bearer valid"); w.Code != 403 {
		t.Fatal(w.Code, w.Body.String())
	}
	idempotent := httptest.NewRequest("GET", "/tags", nil)
	idempotent.Header.Set("Idempotency-Key", "test")
	for _, req := range []*http.Request{
		httptest.NewRequest("GET", "/tags?version=1", nil),
		httptest.NewRequest("GET", "/tags", strings.NewReader("{}")),
		idempotent,
	} {
		req.Header.Set("Authorization", "Bearer valid")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != 400 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	if store.actor.SubjectID != "" {
		t.Fatal("an invalid request reached the catalog")
	}
	empty := call(t, h, "GET", "/tags", "Bearer valid")
	if empty.Code != 200 || strings.TrimSpace(empty.Body.String()) != `{"items":[]}` {
		t.Fatal(empty.Code, empty.Body.String())
	}
	store.catalog = records.TagCatalog{
		Version: 5, Key: "internal",
		Items: []records.TagOption{
			{Key: "internal", Label: "В работе", Color: "green", Active: true, Labels: map[string]string{"en": "In progress"}, Icon: "tag", Description: "Description"},
			{Key: "other", Label: "Old", Color: "neutral"},
		},
	}
	w := call(t, h, "GET", "/tags", "Bearer valid")
	var got map[string]any
	want := map[string]any{"items": []any{
		map[string]any{"label": "В работе", "color": "green", "active": true, "labels": map[string]any{"en": "In progress"}, "icon": "tag", "description": "Description"},
		map[string]any{"label": "Old", "color": "neutral", "active": false},
	}}
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(w.Body.Bytes(), &got) != nil ||
		!reflect.DeepEqual(got, want) || store.actor.KeyID != "key" || store.actor.SubjectID != "owner" {
		t.Fatal(w.Code, w.Body.String(), store.actor)
	}
}
