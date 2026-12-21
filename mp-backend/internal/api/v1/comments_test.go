package v1

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

const commentRecordID = "ef399da7-7e06-4759-8c11-bb4821416dba"
const commentsPath = "/records/Task/" + commentRecordID + "/comments"

type commentStore struct {
	records.Repository
	actor  iam.Principal
	ref    records.Ref
	before string
	limit  int
	input  records.CommentInput
}

func (s *commentStore) Comments(_ context.Context, p iam.Principal, ref records.Ref, before string, limit int) (records.CommentPage, error) {
	s.actor, s.ref, s.before, s.limit = p, ref, before, limit
	return records.CommentPage{CollaborationPage: records.CollaborationPage[records.Comment]{Items: []records.Comment{}, NextCursor: "older"}}, nil
}

func (s *commentStore) router(scopes ...string) http.Handler {
	key := iam.Principal{SubjectID: "owner", KeyID: "key", KeyScopes: scopes}
	return NewRecordRouter(keyDecision(key, nil), &recordhttp.Handler{Repository: s})
}

func TestRecordCommentsPage(t *testing.T) {
	store := new(commentStore)
	h := store.router(iam.RecordReadScope)
	w := call(t, h, "GET", commentsPath+"?limit=7&before=cursor", "Bearer valid")
	var page records.CommentPage
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &page) != nil || page.NextCursor != "older" ||
		store.before != "cursor" || store.limit != 7 || store.actor.SubjectID != "owner" || store.actor.KeyID != "key" ||
		store.ref != (records.Ref{Object: "Task", ID: commentRecordID}) {
		t.Fatal(w.Code, w.Body.String(), store)
	}
	for _, tc := range []struct {
		query string
		limit int
	}{{"", 50}, {"?limit=1", 1}, {"?limit=100", 100}} {
		w := call(t, h, "GET", commentsPath+tc.query, "Bearer valid")
		if w.Code != 200 || store.limit != tc.limit || store.before != "" {
			t.Errorf("%q: status %d, limit %d, before %q", tc.query, w.Code, store.limit, store.before)
		}
	}
	for _, query := range []string{
		"?limit=0", "?limit=101", "?limit=4294967297", "?limit=9223372036854775808",
		"?limit=", "?limit=01", "?limit=%2B1", "?limit=1&limit=2",
		"?before=", "?before=x&before=y", "?category=reply",
	} {
		if w := call(t, h, "GET", commentsPath+query, "Bearer valid"); w.Code != 400 {
			t.Errorf("%s: %d %s", query, w.Code, w.Body.String())
		}
	}
	if w := call(t, h, "GET", commentsPath); w.Code != 401 {
		t.Fatal(w.Code)
	}
	if w := call(t, store.router(iam.RecordWriteScope), "GET", commentsPath, "Bearer valid"); w.Code != 403 {
		t.Fatal(w.Code)
	}
}

func (s *commentStore) PostComment(_ context.Context, p iam.Principal, ref records.Ref, in records.CommentInput) (records.Comment, error) {
	s.actor, s.ref, s.input = p, ref, in
	return records.Comment{CommentInput: in, AuthorID: p.SubjectID}, nil
}

func TestPostRecordComment(t *testing.T) {
	const id = "b3bb0dd9-7e23-49f5-a091-9144bafade5a"
	const fields = `"id":"` + id + `","text":"Да"`
	const body = `{` + fields + `,"format":[{"from":0,"to":2,"bold":true}]}`
	store := new(commentStore)
	h := store.router(iam.RecordReadScope, iam.RecordWriteScope)
	post := func(rt http.Handler, path, contentType, body, key string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer valid")
		r.Header.Set("Content-Type", contentType)
		if key != "" {
			r.Header.Set("Idempotency-Key", key)
		}
		w := httptest.NewRecorder()
		rt.ServeHTTP(w, r)
		return w
	}
	w := post(h, commentsPath, "application/json", body, "")
	var comment records.Comment
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &comment) != nil || comment.ID != id || comment.Text != "Да" ||
		len(store.input.Format) != 1 || !store.input.Format[0].Bold || store.actor.KeyID != "key" || store.ref.ID != commentRecordID {
		t.Fatal(w.Code, w.Body.String(), store)
	}
	store.input = records.CommentInput{}
	for _, tc := range []struct {
		body, query, media, key string
		status                  int
	}{
		{`{` + fields + `,"text":"again"}`, "", "application/json", "", 400},
		{`{` + fields + `,"attachments":[]}`, "", "application/json", "", 400},
		{`{` + fields + `,"replyTo":""}`, "", "application/json", "", 400},
		{`{` + fields + `,"format":[{"to":2,"bold":true}]}`, "", "application/json", "", 400},
		{`{` + fields + `,"authorId":"other"}`, "", "application/json", "", 400},
		{body, "?limit=1", "application/json", "", 400},
		{body, "", "application/json", "other", 400},
		{body, "", "text/plain", "", 415},
		{body + strings.Repeat(" ", 128<<10), "", "application/json", "", 413},
	} {
		w := post(h, commentsPath+tc.query, tc.media, tc.body, tc.key)
		if w.Code != tc.status {
			t.Errorf("%.90s %q %s %q: got %d, want %d", tc.body, tc.query, tc.media, tc.key, w.Code, tc.status)
		}
	}
	for _, scope := range []string{iam.RecordReadScope, iam.RecordWriteScope} {
		if w := post(store.router(scope), commentsPath, "application/json", body, ""); w.Code != 403 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	if store.input.ID != "" {
		t.Fatal("rejected request reached storage")
	}
	if w := call(t, h, "DELETE", commentsPath, "Bearer valid"); w.Code != 405 || w.Header().Get("Allow") != "GET, POST" {
		t.Fatal(w.Code, w.Header())
	}
}

func (s *commentStore) EditComment(_ context.Context, _ iam.Principal, _ records.Ref, id string, edit records.CommentEdit) error {
	s.input = records.CommentInput{ID: id, Text: edit.Text, Format: edit.Format}
	return nil
}

func (s *commentStore) DeleteComment(_ context.Context, _ iam.Principal, _ records.Ref, id string, version int64) error {
	s.input = records.CommentInput{ID: id}
	return nil
}

func TestRecordCommentChangeValidation(t *testing.T) {
	path := commentsPath + "/" + records.NewID()
	store := new(commentStore)
	h := store.router(iam.RecordReadScope, iam.RecordWriteScope)
	for _, scope := range []string{iam.RecordReadScope, iam.RecordWriteScope} {
		for _, method := range []string{"PATCH", "DELETE"} {
			if w := call(t, store.router(scope), method, path, "Bearer valid"); w.Code != 403 {
				t.Fatal(method, scope, w.Code)
			}
		}
	}
	for _, body := range []string{
		`{"text":"Hello"}`, `{"version":1,"text":"  "}`, `{"version":1,"text":"hello","mentions":[]}`,
		`{"version":1,"text":"Hi","format":[{"from":0,"to":3,"bold":true}]}`,
		`{"version":1,"text":"Hi","format":[{"from":0,"to":2,"href":"bad"}]}`,
		`{"version":1,"text":"Hi","format":[{"from":0,"to":1,"bold":true,"bold":true}]}`,
	} {
		r := httptest.NewRequest("PATCH", path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer valid")
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 400 {
			t.Errorf("invalid edit %s returned %d", body, w.Code)
		}
	}
	for _, query := range []string{"", "?version=0", "?version=2&version=1", "?version=3&force=true"} {
		if w := call(t, h, "DELETE", path+query, "Bearer valid"); w.Code != 400 {
			t.Fatal(query, w.Code)
		}
	}
	if store.input.ID != "" {
		t.Fatal("invalid comment mutation reached storage")
	}
}
