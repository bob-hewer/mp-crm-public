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

type optionSpy struct {
	metadataSpy
	records.Repository
	checked records.OptionRequest
	denied  bool
}

func (s *optionSpy) CheckOptionField(_ context.Context, p iam.Principal, input records.OptionRequest) (string, error) {
	if s.denied || p.SubjectID != "account" {
		return "", records.ErrForbidden
	}
	s.checked = input
	return previousRevision, nil
}

func (s *optionSpy) CreateOption(_ context.Context, p iam.Principal, base string, input records.OptionRequest) (records.CreatedOption, error) {
	s.submits++
	if p.SubjectID != "account" || base != previousRevision || !reflect.DeepEqual(input, s.checked) {
		return records.CreatedOption{}, records.ErrInvalid
	}
	return records.CreatedOption{CatalogID: records.NewID(), Revision: savedRevision, Options: json.RawMessage(`["open"]`), Key: "open"}, nil
}

func TestBrowserFieldOptionCreation(t *testing.T) {
	const id = "b626c445-6a7d-4594-98de-00e47bf27728"
	const input = `{"object":"Order","id":"` + id + `","label":"Open"`
	const field = `,"field":"status"`
	spy := new(optionSpy)
	draft := &webTagDrafts{view: records.DraftView{ID: id, Revision: 3}}
	rt := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: spy, RecordAPI: &recordhttp.Handler{Repository: spy, Drafts: draft}})
	headers := []string{"Cookie", rt.cookie(sessionCookie, "signed-in").Name + "=signed-in", "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json"}
	post := func(body string, status int) {
		t.Helper()
		w := call(rt, "POST", "/options", body, headers...)
		if w.Code != status {
			t.Fatal(body, w.Code, w.Body.String())
		}
		if status == 200 {
			var result records.CreatedOption
			if json.Unmarshal(w.Body.Bytes(), &result) != nil || result.Key != "open" || result.Revision != savedRevision || string(result.Options) != `["open"]` {
				t.Fatal(w.Body.String())
			}
		}
	}
	for _, part := range []string{"", `,"field":""`, field + field, field + `,"locale":"de"`, field + `,"catalogId":"forged"`, field + `,"draft":{}`, field + `,"key":"forged"`} {
		post(input+part+"}", 400)
	}
	post(strings.Replace(input, "Open", strings.Repeat("я", 121), 1)+field+"}", 400)
	post(input+field+`,"draftRevision":2}`, 409)
	spy.denied = true
	post(input+field+"}", 403)
	if spy.submits != 0 {
		t.Fatal("unapproved field reached publication")
	}
	spy.denied = false
	post(input+field+`,"draftRevision":3,"locale":"en"}`, 200)
	if spy.checked.Source.Draft == nil || spy.checked.Source.Draft.ID != id || spy.checked.Source.DraftRevision != 3 || spy.checked.Locale != "en" || spy.checked.Label != "Open" || spy.checked.Field != "status" {
		t.Fatal(spy.checked)
	}
	post(input+field+"}", 200)
	if spy.checked.Source.Draft != nil || spy.checked.Locale != "" || spy.submits != 2 {
		t.Fatal(spy.checked)
	}
}
