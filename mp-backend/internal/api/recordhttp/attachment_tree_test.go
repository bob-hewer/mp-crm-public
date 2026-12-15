package recordhttp_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/api/v1"
	"mpcrm/internal/api/web"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type treeStore struct {
	records.Repository
	web.Sessions
	calls int
	root  records.Ref
	actor iam.Principal
	query records.AttachmentTreeQuery
}

func (s *treeStore) AuthenticateSession(context.Context, string) (iam.Session, error) {
	return iam.Session{Principal: iam.Principal{SubjectID: "reader"}, CSRFToken: "token"}, nil
}

func (s *treeStore) AttachmentTree(_ context.Context, p iam.Principal, root records.Ref, q records.AttachmentTreeQuery) (records.AttachmentTreePage, error) {
	s.calls++
	s.actor, s.root, s.query = p, root, q
	if q.Field == "" {
		return records.AttachmentTreePage{MaxDepth: records.MaxAttachmentDepth}, nil
	}
	size, next := int64(0), q.Offset+1
	return records.AttachmentTreePage{
		Items:    []records.AttachmentTreeItem{{Kind: "file", ID: records.NewID(), Name: "empty.txt", Size: &size}},
		MaxDepth: records.MaxAttachmentDepth, NextOffset: &next,
	}, nil
}

func TestBrowserAttachmentTree(t *testing.T) {
	const origin = "https://crm.example"
	root := records.Ref{Object: "Order", ID: records.NewID()}
	path := "/records/Order/" + root.ID + "/attachment-tree"
	store := new(treeStore)
	handler := &recordhttp.Handler{Repository: store}
	browser := web.NewRouter(origin, web.Providers{RecordAPI: handler, Sessions: store})
	session, _ := browser.CredentialCookieNames()
	run := func(method, suffix, body, csrf, key string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path+suffix, strings.NewReader(body))
		r.Header.Set("Origin", origin)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-CSRF-Token", csrf)
		r.AddCookie(&http.Cookie{Name: session, Value: "session"})
		if key != "" {
			r.Header.Set("Idempotency-Key", key)
		}
		w := httptest.NewRecorder()
		browser.ServeHTTP(w, r)
		return w
	}
	w := httptest.NewRecorder()
	v1.NewRecordRouter(nil, handler).ServeHTTP(w, httptest.NewRequest("POST", path, nil))
	if w.Code != 404 {
		t.Fatal("attachment tree exposed on integration API", w.Code)
	}
	if w := run("GET", "", "", "token", ""); w.Code != 405 {
		t.Fatal("unexpected method", w.Code)
	}
	if w := run("POST", "", "{}", "wrong", ""); w.Code != 403 {
		t.Fatal("missing CSRF check", w.Code)
	}
	if run("POST", "?field=files", "{}", "token", "").Code != 400 || run("POST", "", "{}", "token", "ignored").Code != 400 {
		t.Fatal("unexpected query parameters or idempotency key")
	}
	customerID := records.NewID()
	hop := `{"field":"customer","object":"Customer","id":"` + customerID + `"}`
	for _, body := range []string{
		"", `null`, `[]`, `{"extra":1}`, `{"field":""}`, `{"field":null}`, `{"field":"$avatar"}`, `{"field":"$comments"}`,
		`{"includeTotal":null}`, `{"includeTotal":"true"}`, `{"includeTotal":true,"field":"$comment"}`,
		`{"includeTotal":true,"path":[` + hop + `]}`, `{"path":[` + strings.Replace(hop, "customer", "$comment", 1) + `]}`, `{"field":"a.b"}`,
		`{"limit":null}`, `{"limit":0}`, `{"limit":201}`, `{"limit":1,"limit":2}`, `{"offset":null}`,
		`{"offset":-1}`, `{"offset":2147483648}`, `{"offset":"0"}`, `{"offset":1.1}`, `{"path":null}`, `{"path":{}}`,
		`{"path":[null]}`, `{"path":[{"field":"customer","object":"Customer"}]}`,
		`{"path":[` + strings.TrimSuffix(hop, "}") + `,"other":true}]}`,
		`{"path":[` + strings.Replace(hop, "customer", "a.b", 1) + `]}`,
		`{"path":[` + strings.Replace(hop, "Customer", "bad", 1) + `]}`,
		`{"path":[` + strings.Replace(hop, `"id":"`, `"id":"bad`, 1) + `]}`,
		`{"path":[` + strings.Repeat(hop+",", 4) + hop + `]}`,
	} {
		if w := run("POST", "", body, "token", ""); w.Code != 400 {
			t.Errorf("body %q got %d", body, w.Code)
		}
	}
	if store.calls != 0 {
		t.Fatal("invalid input reached the repository")
	}
	if w := run("POST", "", "{}", "token", ""); w.Code != 200 || store.calls != 1 || store.root != root || store.actor.SubjectID != "reader" ||
		store.query.Limit != records.DefaultPageSize || store.query.Offset != 0 || store.query.Field != "" || len(store.query.Path) != 0 {
		t.Fatal("incorrect root query", w.Code, store.query)
	}
	w = run("POST", "", `{"path":[`+hop+`],"field":"files","limit":200,"offset":10}`, "token", "")
	q := store.query
	if w.Code != 200 || store.calls != 2 || q.Limit != 200 || q.Offset != 10 || q.Field != "files" || len(q.Path) != 1 ||
		q.Path[0].Field != "customer" || q.Path[0].Object != "Customer" || q.Path[0].ID != customerID {
		t.Fatal("incorrect nested query", w.Code, q)
	}
	var page records.AttachmentTreePage
	if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil || page.MaxDepth != 4 || page.NextOffset == nil || *page.NextOffset != 11 ||
		len(page.Items) != 1 || page.Items[0].Size == nil || *page.Items[0].Size != 0 || !strings.Contains(w.Body.String(), `"nextOffset":11`) {
		t.Fatal("incorrect page", w.Body.String(), err)
	}

	hops := []string{hop}
	for len(hops) < records.MaxAttachmentDepth {
		hops = append(hops, strings.Replace(hop, customerID, records.NewID(), 1))
	}
	w = run("POST", "", `{"path":[`+strings.Join(hops, ",")+`]}`, "token", "")
	if w.Code != 200 || len(store.query.Path) != 4 || !strings.Contains(w.Body.String(), `"items":[]`) || strings.Contains(w.Body.String(), "nextOffset") {
		t.Fatal("incorrect last level", w.Code, w.Body.String())
	}
	w = run("POST", "", `{"path":[`+hop+`],"field":"$comment"}`, "token", "")
	if w.Code != 200 || store.query.Field != "$comment" || len(store.query.Path) != 1 {
		t.Fatal("discussion folder on a linked record", w.Code, store.query)
	}
	w = run("POST", "", `{"includeTotal":true}`, "token", "")
	if w.Code != 200 || !store.query.IncludeTotal {
		t.Fatal("root file count", w.Code, store.query)
	}

}
