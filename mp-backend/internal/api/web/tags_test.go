package web

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type webTagStore struct {
	records.Repository
	actor   iam.Principal
	saved   records.TagCatalog
	source  records.QuerySource
	label   string
	locale  string
	failure error
}

func (s *webTagStore) TagCatalog(_ context.Context, p iam.Principal) (records.TagCatalog, error) {
	s.actor = p
	return s.saved, s.failure
}

func (s *webTagStore) SaveTagCatalog(_ context.Context, p iam.Principal, input records.TagCatalog) (records.TagCatalog, error) {
	s.actor, s.saved = p, input
	input.Version++
	return input, s.failure
}

func (s *webTagStore) CreateTag(_ context.Context, p iam.Principal, source records.QuerySource, label, locale string) (records.TagCatalog, error) {
	s.actor, s.source, s.label, s.locale = p, source, label, locale
	item := records.TagOption{Key: "pechat", Label: label, Color: "neutral", Active: true}
	return records.TagCatalog{Version: 1, Key: item.Key, Items: []records.TagOption{item}}, s.failure
}

type webTagDrafts struct {
	recordhttp.DraftService
	view  records.DraftView
	ref   records.Ref
	actor iam.Principal
}

func (s *webTagDrafts) QueryInput(_ context.Context, p iam.Principal, ref records.Ref) (records.DraftView, error) {
	s.actor, s.ref = p, ref
	return s.view, nil
}

func TestBrowserTagCatalog(t *testing.T) {
	store := new(webTagStore)
	admin := false
	rt := NewRouter(origin, Providers{
		Sessions:        new(testIAM),
		RecordAPI:       &recordhttp.Handler{Repository: store},
		IsAdministrator: func(_ context.Context, p iam.Principal) (bool, error) { return admin && p.SubjectID == "account", nil },
	})
	cookie := rt.cookie(sessionCookie, "signed-in").Name + "=signed-in"
	headers := []string{"Cookie", cookie, "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json"}
	for _, tc := range []struct {
		method, path, body string
		headers            []string
		status             int
	}{
		{"GET", "/tags", "", nil, 401},
		{"GET", "/tags", "{}", headers, 400},
		{"GET", "/tags?object=Order", "", headers, 400},
		{"GET", "/tags", "", append(headers, "Authorization", "Bearer key"), 401},
		{"POST", "/tags", "{}", headers[:4], 403},
		{"POST", "/tags", "{}", append(headers, "Idempotency-Key", "once"), 400},
		{"PUT", "/tags", "{}", headers[:4], 403},
		{"PUT", "/tags", `{"version":0,"items":[]}`, headers, 403},
	} {
		if w := call(rt, tc.method, tc.path, tc.body, tc.headers...); w.Code != tc.status {
			t.Fatal(tc, w.Code, w.Body.String())
		}
	}
	admin = true
	for _, body := range []string{
		`{"items":[]}`, `{"version":0,"items":null}`, `{"version":-1,"items":[]}`,
		`{"version":0,"items":[],"key":"forged"}`, `{"version":0,"items":[],"items":[]}`,
		`{"version":0,"items":[{"key":"","label":"New","color":""}]}`,
		`{"version":0,"items":[{"key":"","label":"New","color":"","active":null}]}`,
		`{"version":0,"items":[{"key":"","label":"New","color":"","active":true,"extra":false}]}`,
		`{"version":0,"items":[{"key":"","label":"New","color":"","active":true,"icon":null}]}`,
		`{"version":0,"items":[{"key":"","label":"New","color":"","active":true,"labels":null}]}`,
		`{"version":0,"items":[{"key":"","label":"New","color":"","active":true,"labels":{"en":null}}]}`,
		`{"version":0,"items":[{"key":"","label":"New","color":"","active":true,"labels":{"fr":"Nom"}}]}`,
	} {
		if w := call(rt, "PUT", "/tags", body, headers...); w.Code != 400 {
			t.Fatal(body, w.Code, w.Body.String())
		}
	}
	if store.actor.SubjectID != "" {
		t.Fatal("invalid request reached the tag store")
	}
	w := call(rt, "GET", "/tags", "", "Cookie", cookie)
	var view records.TagCatalog
	if w.Code != 200 || store.actor.SubjectID != "account" || w.Header().Get("Cache-Control") != "no-store" ||
		json.Unmarshal(w.Body.Bytes(), &view) != nil || view.Items == nil || len(view.Items) != 0 {
		t.Fatal(w.Code, w.Body.String())
	}
	const input = `{"version":0,"items":[{"key":"custom","label":"New","color":"primary","active":true,"description":"Example","icon":"bookmark-filled","labels":{"ru":"Новый","en":"New"}}]}`
	w = call(rt, "PUT", "/tags", input, headers...)
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &view) != nil || view.Version != 1 || len(store.saved.Items) != 1 ||
		!reflect.DeepEqual(store.saved.Items[0], records.TagOption{Key: "custom", Label: "New", Color: "primary", Active: true, Description: "Example", Icon: "bookmark-filled", Labels: map[string]string{"ru": "Новый", "en": "New"}}) {
		t.Fatal(w.Code, w.Body.String(), store.saved)
	}
	store.failure = records.ErrVersionConflict
	if w := call(rt, "PUT", "/tags", input, headers...); w.Code != 409 {
		t.Fatal(w.Code, w.Body.String())
	}
}

func TestBrowserTagCreation(t *testing.T) {
	const id = "b626c445-6a7d-4594-98de-00e47bf27728"
	const input = `{"object":"Order","id":"` + id + `","label":"Печать"`
	store := new(webTagStore)
	drafts := &webTagDrafts{view: records.DraftView{ID: id, Revision: 2, Values: map[string]any{"name": "Draft"}}}
	api := &recordhttp.Handler{Repository: store, Drafts: drafts}
	rt := NewRouter(origin, Providers{Sessions: new(testIAM), RecordAPI: api})
	cookie := rt.cookie(sessionCookie, "signed-in").Name + "=signed-in"
	headers := []string{"Cookie", cookie, "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json"}
	for _, body := range []string{
		`{"label":"New"}`, input + `,"label":"New"}`, input + `,"draftRevision":0}`, input + `,"draftRevision":null}`,
		input + `,"locale":null}`, input + `,"locale":""}`, input + `,"locale":"fr"}`, input + `,"locale":1}`,
		input + `,"draftRevision":2,"draft":{}}`, input + `,"key":"new"}`, input + `,"actor":"other"}`,
		strings.Replace(input, id, "bad", 1) + "}", strings.Replace(input, "Печать", " ", 1) + "}",
	} {
		if w := call(rt, "POST", "/tags", body, headers...); w.Code != 400 {
			t.Fatal(body, w.Code, w.Body.String())
		}
	}
	if drafts.actor.SubjectID != "" || store.actor.SubjectID != "" {
		t.Fatal("invalid creation reached the repository or draft service")
	}
	const draft = input + `,"draftRevision":2,"locale":"ru"}`
	if w := call(rt, "POST", "/tags", input+`,"draftRevision":1}`, headers...); w.Code != 409 {
		t.Fatal(w.Code, w.Body.String())
	}
	drafts.view.Conflicts = []records.DraftVersionConflict{{Object: "Order", ID: id}}
	if w := call(rt, "POST", "/tags", draft, headers...); w.Code != 409 || store.actor.SubjectID != "" {
		t.Fatal(w.Code, w.Body.String())
	}
	drafts.view.Conflicts = nil
	w := call(rt, "POST", "/tags", draft, headers...)
	var view records.TagCatalog
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &view) != nil || view.Key != "pechat" || len(view.Items) != 1 ||
		store.actor.SubjectID != "account" || drafts.actor.SubjectID != "account" || store.label != "Печать" || store.locale != "ru" ||
		drafts.ref != (records.Ref{Object: "Order", ID: id}) || store.source.DraftRevision != 2 ||
		store.source.Draft == nil || store.source.Draft.Values["name"] != "Draft" {
		t.Fatal(w.Code, w.Body.String(), store.source, drafts.ref)
	}
	api.Drafts = nil
	if w := call(rt, "POST", "/tags", draft, headers...); w.Code != 503 {
		t.Fatal(w.Code, w.Body.String())
	}
	w = call(rt, "POST", "/tags", input+"}", headers...)
	if w.Code != 200 || store.locale != "" || !reflect.DeepEqual(store.source, records.QuerySource{Object: "Order", ID: id}) {
		t.Fatal(w.Code, w.Body.String(), store.source)
	}
	store.failure = records.ErrForbidden
	if w := call(rt, "POST", "/tags", input+"}", headers...); w.Code != 403 {
		t.Fatal(w.Code, w.Body.String())
	}
}
