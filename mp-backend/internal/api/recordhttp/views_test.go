package recordhttp

import (
	"context"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type viewRequestStore struct {
	records.Repository
	records.ViewRepository
	got records.ViewSpec
}

func (s *viewRequestStore) CreateView(_ context.Context, _ iam.Principal, object string, spec records.ViewSpec) (records.SavedView, error) {
	s.got = spec
	return records.SavedView{ID: records.NewID(), Version: 1, ViewSpec: spec}, nil
}

func TestViewRequest(t *testing.T) {
	store := new(viewRequestStore)
	h := Handler{Repository: store}
	const base = "/records/Deal/views"
	const id = "1ab06314-d3ef-4aa3-9068-8b25a055bc93"
	const spec = `"name":"Open deals","scope":"personal"`
	for _, path := range []string{base + "/", base + "/bad", base + "/preferences/x", base + "/" + id + "/preferences"} {
		if _, ok := Match(path); ok {
			t.Errorf("accepted route %s", path)
		}
	}
	call := func(method, path, body string) (Result, error) {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		route, ok := Match(r.URL.Path)
		if !ok || !route.views {
			t.Fatal("route", r.URL.Path)
		}
		return h.Execute(httptest.NewRecorder(), r, iam.Principal{}, route)
	}
	for _, tc := range []struct{ method, path, body string }{
		{"GET", base, "{}"},
		{"GET", base + "?owner=id", ""},
		{"DELETE", base + "/" + id, ""},
		{"DELETE", base + "/" + id + "?version=1&version=2", ""},
		{"DELETE", base + "/" + id + "?version=1", "{}"},
		{"PUT", base + "/" + id, `{` + spec + `}`},
		{"PUT", base + "/" + id, `{` + spec + `,"version":0}`},
		{"PUT", base + "/preferences", `{"favorites":[]}`},
		{"PUT", base + "/preferences", `{"version":0,"favorites":null}`},
		{"PUT", base + "/preferences", `{"version":0,"favorites":[],"defaultId":null}`},
		{"PUT", base + "/preferences", `{"version":0,"favorites":["` + id + `","` + id + `"]}`},
		{"PUT", base + "/preferences", `{"version":0,"favorites":[],"user":"other"}`},
	} {
		if _, err := call(tc.method, tc.path, tc.body); !errors.Is(err, records.ErrInvalid) {
			t.Error(tc, err)
		}
	}
	for _, extra := range []string{
		`"owner":"other"`, `"name":"duplicate"`, `"scope":"shared"`, `"Scope":"personal"`, `"version":1`,
		`"source":{}`, `"candidateField":"other"`, `"filter":null`, `"filterText":"name = 1"`, `"limit":50`,
		`"sort":[{"field":"name","desc":null}]`, `"columns":[]`, `"columns":[{"field":"name","extra":false}]`,
		`"columns":[{"field":"name","width":0}]`, `"columns":[{"field":"name","width":4097}]`,
		`"columns":[{"field":"name","hidden":null}]`, `"columns":[{"field":"name","pinned":"top"}]`,
		`"columns":[{"field":"name"},{"field":"name"}]`,
		`"smartFilter":true`, `"smartFilter":null`, `"replaceFilter":"true"`,
		`"replaceFilter":true,"filter":{"field":"name","op":"isNull"}`,
		`"smartFilter":true,"filter":{"field":"name","op":"isNull"},"sort":[]`,
		`"smartFilter":true,"filter":{"field":"name","op":"isNull"},"sort":[{"field":"name"}]`,
		`"smartFilter":true,"filter":{"field":"name","op":"isNull"},"columns":[{"field":"name"}]`,
	} {
		if _, err := call("POST", base, `{`+spec+`,`+extra+`}`); !errors.Is(err, records.ErrInvalid) {
			t.Error(extra, err)
		}
	}
	out, err := call("POST", base, `{`+spec+`,"filter":{"field":"name","op":"isNull"},"sort":[{"field":"name","desc":true}],"columns":[{"field":"name","pinned":"right","width":128}]}`)
	if err != nil || out.Status != 201 || len(store.got.Filter) == 0 || len(store.got.Sort) != 1 || !store.got.Sort[0].Desc || len(store.got.Columns) != 1 || store.got.Columns[0].Width != 128 || store.got.Columns[0].Pinned != "right" {
		t.Fatal(out, err)
	}
	for _, tc := range []struct {
		flags          string
		smart, replace bool
	}{
		{"", false, false},
		{`,"smartFilter":true`, true, false},
		{`,"smartFilter":true,"replaceFilter":true`, true, true},
	} {
		out, err := call("POST", base, `{`+spec+`,"filter":{"field":"name","op":"isNull"}`+tc.flags+`}`)
		if err != nil || out.Status != 201 || store.got.SmartFilter != tc.smart || store.got.ReplaceFilter != tc.replace || !store.got.FilterOnly() {
			t.Fatal(tc, store.got, err)
		}
	}
}
