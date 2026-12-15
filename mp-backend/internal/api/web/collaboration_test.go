package web

import (
	"context"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type browserDiscussion struct {
	Collaboration
	actor   iam.Principal
	card    records.Ref
	comment records.CommentInput
}

func (s *browserDiscussion) PostComment(_ context.Context, p iam.Principal, ref records.Ref, in records.CommentInput) (records.Comment, error) {
	s.actor, s.card, s.comment = p, ref, in
	if in.Text == "conflict" {
		return records.Comment{}, records.ErrConflict
	}
	return records.Comment{CommentInput: in, AuthorID: p.SubjectID}, nil
}

func (s *browserDiscussion) Notifications(_ context.Context, p iam.Principal, category records.NotificationCategory, before string, limit int) (records.Inbox, error) {
	if p.SubjectID != "account" || category != records.Mention || before != "previous" || limit != 2 {
		return records.Inbox{}, records.ErrInvalid
	}
	return records.Inbox{CollaborationPage: records.CollaborationPage[records.Notification]{Items: []records.Notification{}}}, nil
}

func TestCollaborationBrowserBoundary(t *testing.T) {
	store := new(browserDiscussion)
	rt := NewRouter(origin, Providers{Sessions: new(testIAM), Collaboration: store})
	cookie := rt.cookie(sessionCookie, "signed-in").Name + "=signed-in"
	headers := []string{"Cookie", cookie, "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json"}
	card, id := records.NewID(), records.NewID()
	path := "/records/Note/" + card
	for _, op := range []struct{ method, path string }{
		{"POST", path + "/comments"}, {"PUT", path + "/favorite"}, {"DELETE", path + "/favorite"},
		{"POST", "/notifications/" + id + "/read"}, {"POST", "/notifications/" + id + "/dismiss"}, {"POST", "/notifications/read-all"},
	} {
		for _, tc := range []struct {
			headers []string
			want    int
		}{
			{[]string{"Origin", origin}, 401}, {headers[:4], 403}, {[]string{"Cookie", cookie, "Authorization", "Bearer key", "Origin", origin}, 401},
			{[]string{"Cookie", cookie, "Origin", "https://elsewhere.test", "X-CSRF-Token", "session-csrf"}, 403},
		} {
			if w := call(rt, op.method, op.path, "{}", tc.headers...); w.Code != tc.want {
				t.Fatal(op, w.Code, w.Body.String())
			}
		}
	}
	for _, p := range []string{path + "/comments", "/favorites", "/notifications"} {
		if w := call(rt, "GET", p, ""); w.Code != 401 {
			t.Fatal(p, w.Code)
		}
	}
	post := func(raw string, want int) {
		t.Helper()
		if w := call(rt, "POST", path+"/comments", raw, headers...); w.Code != want {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	prefix := `{"id":"` + id + `",`
	for _, bad := range []string{
		`"text":"a","text":"b"`, `"text":"a","authorId":"override"`, `"text":"  "`, `"text":null`, `"Text":"a"`, `"text":"a","mentions":["` + card + `","` + card + `"]`,
		`"text":"a","replyTo":"` + id + `"`, `"text":"a","attachments":["invalid"]`, `"text":"` + strings.Repeat("x", records.MaxCommentBytes+1) + `"`,
	} {
		post(prefix+bad+"}", 400)
	}
	for _, bad := range []string{
		`null`, `{}`, `[null]`, `[{"to":1,"bold":true}]`, `[{"from":0,"bold":true}]`,
		`[{"from":null,"to":1,"bold":true}]`, `[{"from":0,"to":1,"bold":true,"italic":null}]`,
		`[{"from":0,"to":1,"Bold":true}]`, `[{"from":0,"to":1,"bold":true,"bold":true}]`,
		`[{"from":0,"to":1,"bold":"true"}]`, `[{"from":0,"to":1.5,"bold":true}]`,
		`[{"from":0,"to":1,"bold":true,"href":""}]`, `[{"from":0,"to":1,"bold":true,"font":"custom"}]`,
		`[{"from":0,"to":1,"code":true,"italic":true}]`, `[{"from":0,"to":2,"bold":true}]`,
	} {
		post(prefix+`"text":"🙂","format":`+bad+"}", 400)
	}
	if store.actor.SubjectID != "" {
		t.Fatal("invalid request reached the repository")
	}
	post(prefix+`"text":"hello"}`, 201)
	format := `"format":[{"from":0,"to":1,"bold":true,"href":"https://example.test"}]`
	if w := call(rt, "POST", path+"/comments", prefix+`"text":"🙂",`+format+"}", headers...); w.Code != 201 ||
		!strings.Contains(w.Body.String(), format) || len(store.comment.Format) != 1 || !store.comment.Format[0].Bold {
		t.Fatal(w.Code, w.Body.String())
	}
	if w := call(rt, "POST", "/notifications/read-all", `{"category":"mention"}`, headers...); w.Code != 400 {
		t.Fatal(w.Code, w.Body.String())
	}
	if store.actor.SubjectID != "account" || store.card.ID != card || store.card.Object != "Note" || store.comment.ID != id {
		t.Fatal(store)
	}
	post(prefix+`"text":"conflict"}`, 409)
	for _, query := range []string{"?limit=101", "?category=bad", "?limit=1&limit=2", "?recipientId=other", "?category="} {
		if w := call(rt, "GET", "/notifications"+query, "", headers...); w.Code != 400 {
			t.Fatal(query, w.Code)
		}
	}
	if w := call(rt, "GET", "/notifications?before=previous&category=mention&limit=2", "", headers...); w.Code != 200 || w.Body.String() != "{\"items\":[],\"unread\":0}\n" {
		t.Fatal(w.Code, w.Body.String())
	}
}
