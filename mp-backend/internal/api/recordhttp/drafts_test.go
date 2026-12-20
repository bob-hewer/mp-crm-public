package recordhttp

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type draftCalls struct {
	DraftService
	action, key string
	ref, target records.Ref
	actor       iam.Principal
	revision    int64
	change      records.DraftPatch
}

func (d *draftCalls) Open(_ context.Context, p iam.Principal, obj, key string, _ ...string) (records.DraftView, error) {
	d.action, d.actor, d.ref, d.key = "open", p, records.Ref{Object: obj}, key
	return records.DraftView{ID: draftID, Revision: 1, Values: map[string]any{}}, nil
}
func (d *draftCalls) Get(_ context.Context, p iam.Principal, ref records.Ref, _ ...string) (records.DraftView, error) {
	d.action, d.actor, d.ref = "get", p, ref
	return records.DraftView{ID: ref.ID, Revision: 2}, nil
}
func (d *draftCalls) Patch(_ context.Context, p iam.Principal, ref records.Ref, rev int64, cmd records.DraftPatch, _ ...string) (records.DraftView, error) {
	d.action, d.actor, d.ref, d.revision, d.change = "patch", p, ref, rev, cmd
	return records.DraftView{ID: ref.ID, Revision: rev + 1, Values: cmd.Values}, nil
}
func (d *draftCalls) Save(_ context.Context, p iam.Principal, ref records.Ref, rev int64) (records.Row, error) {
	d.action, d.actor, d.ref, d.revision = "save", p, ref, rev
	return records.Row{ID: ref.ID, Version: 1}, nil
}
func (d *draftCalls) SaveTask(ctx context.Context, p iam.Principal, ref records.Ref, rev int64, options records.TaskDraftSave) (records.Row, error) {
	d.target = options.Context
	return d.Save(ctx, p, ref, rev)
}
func (d *draftCalls) Discard(_ context.Context, p iam.Principal, ref records.Ref, rev int64) error {
	d.action, d.actor, d.ref, d.revision = "discard", p, ref, rev
	return nil
}

const draftID = "ef399da7-7e06-4759-8c11-bb4821416dba"
const draftCollection = "/records/Invoice/drafts"
const draftPath = draftCollection + "/" + draftID

func TestDraftTaskContext(t *testing.T) {
	const id = "44645486-04e2-450e-a3bb-23efbcd633b1"
	const link = `{"object":"Invoice","id":"` + id + `"}`
	for _, tc := range []struct {
		object, keyID, target string
		valid                 bool
	}{
		{"Task", "", link, true},
		{"Invoice", "", link, false},
		{"Task", "api", link, false},
		{"Task", "", "null", false},
		{"Task", "", `{"object":"Invoice","id":"bad"}`, false},
		{"Task", "", `{"object":"Invoice","id":"` + id + `","extra":true}`, false},
		{"Task", "", link + `,"extra":true`, false},
	} {
		store := new(draftCalls)
		h := Handler{Drafts: store}
		r := httptest.NewRequest("POST", "/records/"+tc.object+"/drafts/"+draftID+"/save", strings.NewReader(`{"revision":7,"taskContext":`+tc.target+`}`))
		r.Header.Set("Content-Type", "application/json")
		route, _ := Match(r.URL.Path)
		result, err := h.Execute(httptest.NewRecorder(), r, iam.Principal{SubjectID: "owner", KeyID: tc.keyID}, route)
		if !tc.valid {
			if !errors.Is(err, records.ErrInvalid) || store.action != "" {
				t.Fatal(tc, err, store)
			}
		} else if err != nil || result.Status != 201 || store.revision != 7 || store.target != (records.Ref{Object: "Invoice", ID: id}) {
			t.Fatal(tc, result, err, store)
		}
	}
}

func TestDraftExchange(t *testing.T) {
	actor := iam.Principal{SubjectID: "owner", KeyID: "integration"}
	for _, tc := range []struct {
		method, path, body, key, action string
		status                          int
		rev                             int64
	}{
		{"POST", draftCollection, "", "open-17", "open", 201, 0},
		{"GET", draftPath, "", "", "get", 200, 0},
		{"PATCH", draftPath, `{"revision":7,"values":{"count":null},"related":[{"object":"Line","id":"44645486-04e2-450e-a3bb-23efbcd633b1","values":{"line":2}}],"removeRelated":["d9898dc6-7a8e-4e51-9fea-34cf9034481d"]}`, "", "patch", 200, 7},
		{"DELETE", draftPath + "?revision=7", "", "", "discard", 204, 7},
		{"POST", draftPath + "/save", `{"revision":8}`, "", "save", 201, 8},
	} {
		t.Run(tc.action, func(t *testing.T) {
			store := new(draftCalls)
			h := Handler{Drafts: store}
			r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			if tc.key != "" {
				r.Header.Set("Idempotency-Key", tc.key)
			}
			if tc.body != "" {
				r.Header.Set("Content-Type", "application/json")
			}
			route, ok := Match(r.URL.Path)
			if !ok {
				t.Fatalf("unmatched route %s", r.URL.Path)
			}
			out, err := h.Execute(httptest.NewRecorder(), r, actor, route)
			if err != nil || out.Status != tc.status || store.action != tc.action || store.key != tc.key || store.revision != tc.rev || store.ref.Object != "Invoice" || !reflect.DeepEqual(store.actor, actor) {
				t.Fatal(out, err, store)
			}
			if tc.action != "open" && store.ref.ID != draftID {
				t.Fatal(store.ref)
			}
			if tc.action == "patch" {
				value, ok := store.change.Values["count"]
				if !ok || value != nil || !reflect.DeepEqual(store.change.RemoveRelated, []string{"d9898dc6-7a8e-4e51-9fea-34cf9034481d"}) || len(store.change.Related) != 1 || store.change.Related[0].Version != 0 || store.change.Related[0].Values["line"] != json.Number("2") {
					t.Fatal(store.change)
				}
				v := out.Body.(records.DraftView)
				if v.Revision != 8 || len(v.Issues) != 0 {
					t.Fatal(v)
				}
			}
			if tc.action == "discard" && out.Body != nil {
				t.Fatal(out.Body)
			}
		})
	}
}
func TestDraftExchangeRejectsAmbiguousCommands(t *testing.T) {
	for _, tc := range []struct {
		method, path, body, key, media string
		want                           error
	}{
		{"POST", draftCollection, `{}`, "", "", records.ErrInvalid}, {"POST", draftCollection + "?version=1", "", "", "", records.ErrInvalid},
		{"GET", draftPath, "", "unsupported", "", records.ErrInvalid}, {"PATCH", draftPath, `{"revision":1,"values":{}}`, "unsupported", "application/json", records.ErrInvalid},
		{"PATCH", draftPath, `{"revision":1,"values":{},"id":"x"}`, "", "application/json", records.ErrInvalid},
		{"PATCH", draftPath, `{"revision":1,"values":{},"related":[{"object":"Line","id":"44645486-04e2-450e-a3bb-23efbcd633b1","version":3,"values":{}}]}`, "", "application/json", records.ErrInvalid},
		{"PATCH", draftPath, `{"revision":1,"version":2,"values":{}}`, "", "application/json", records.ErrInvalid},
		{"PATCH", draftPath, `{"revision":1,"values":{},"revision":2}`, "", "application/json", records.ErrInvalid},
		{"PATCH", draftPath, `{"revision":1,"values":null}`, "", "application/json", records.ErrInvalid},
		{"PATCH", draftPath, `{"revision":1,"values":{}}`, "", "text/plain", errMedia},
		{"PATCH", draftPath, `{"revision":0,"values":{}}`, "", "application/json", records.ErrInvalid},
		{"PATCH", draftPath, `{"revision":1,"values":{},"removeRelated":["invalid"]}`, "", "application/json", records.ErrInvalid},
		{"PATCH", draftPath, `{"revision":1,"values":{},"removeRelated":null}`, "", "application/json", records.ErrInvalid},
		{"PATCH", draftPath, `{"revision":1,"values":{},"removeRelated":["` + draftID + `","` + draftID + `"]}`, "", "application/json", records.ErrInvalid},
		{"DELETE", draftPath, "", "", "", records.ErrInvalid}, {"DELETE", draftPath + "?revision=2&revision=2", "", "", "", records.ErrInvalid},
		{"POST", draftPath + "/save", `{"revision":1,"values":{}}`, "", "application/json", records.ErrInvalid},
		{"POST", draftPath + "/save", `{"revision":1e1}`, "", "application/json", records.ErrInvalid},
		{"POST", draftPath + "/save", `{"revision":1}`, "unsupported", "application/json", records.ErrInvalid},
	} {
		store := new(draftCalls)
		h := Handler{Drafts: store}
		r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		if tc.media != "" {
			r.Header.Set("Content-Type", tc.media)
		}
		if tc.key != "" {
			r.Header.Set("Idempotency-Key", tc.key)
		}
		route, ok := Match(r.URL.Path)
		if !ok {
			t.Fatal(tc.path)
		}
		_, err := h.Execute(httptest.NewRecorder(), r, iam.Principal{}, route)
		if !errors.Is(err, tc.want) || store.action != "" {
			t.Errorf("%s %s %s accepted: %s %v", tc.method, tc.path, tc.body, store.action, err)
		}
	}
}

func TestServerDraftNeverFallsBackToBusinessRecordRepository(t *testing.T) {
	route, _ := Match(draftCollection)
	h := Handler{Repository: struct{ records.Repository }{}}
	r := httptest.NewRequest("POST", draftCollection, nil)
	if _, err := h.Execute(httptest.NewRecorder(), r, iam.Principal{}, route); !errors.Is(err, records.ErrUnavailable) {
		t.Fatal(err)
	}
}
