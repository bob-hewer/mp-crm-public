package web

import (
	"context"
	"encoding/json"
	"maps"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
	"mpcrm/resources"
)

const transferRoot = "/admin/configuration/"
const transferRecord = "ca44145f-d1bc-47e1-a194-1a682da60e9b"
const transferObject = `{"fields":{"qty":{"type":"integer"}}}`

type configurationFixture struct {
	Metadata
	transfer.Publisher
	records.Repository
	catalog                      *metadata.Catalog
	admin, update                bool
	matches                      map[string][]records.DuplicateMatch
	exports, inspections, writes int
	number                       any
}

func (f *configurationFixture) BeginTransfer(ctx context.Context, _ iam.Principal, _ string) (context.Context, error) {
	return ctx, nil
}
func (f *configurationFixture) FinishTransfer(context.Context, iam.Principal, transfer.Totals, string) error {
	return nil
}
func (f *configurationFixture) TransferHistory(context.Context, iam.Principal, int, int) ([]transfer.Operation, error) {
	return []transfer.Operation{}, nil
}

func (f *configurationFixture) Snapshot() *metadata.Catalog { return f.catalog }

func (f *configurationFixture) ImportPeers(context.Context, iam.Principal, string, *metadata.Catalog, []records.Node) (map[string][]records.DuplicateMatch, error) {
	return nil, nil
}

func (f *configurationFixture) ExportSelection(_ context.Context, p iam.Principal, base string, ids map[string][]string) (map[string][]records.Row, error) {
	f.exports++
	if p.SubjectID != "account" || base != f.catalog.Digest() {
		return nil, records.ErrInvalid
	}
	if len(ids) == 0 {
		return nil, nil
	}
	if len(ids["Deal"]) != 1 || ids["Deal"][0] != transferRecord {
		return nil, records.ErrInvalid
	}
	return map[string][]records.Row{"Deal": {{ID: transferRecord, Values: map[string]any{"name": "Sample", "qty": json.Number("9007199254740993")}}}}, nil
}

func (f *configurationFixture) ImportMatches(_ context.Context, _ iam.Principal, _ string, rows []records.Node) (map[string][]records.DuplicateMatch, error) {
	if len(rows) == 1 {
		f.number = rows[0].Values["qty"]
	}
	return f.matches, nil
}

func (f *configurationFixture) InspectImport(_ context.Context, _ iam.Principal, _ string, _ *metadata.Catalog, _ [][]records.Node, _ []records.Ref) error {
	f.inspections++
	return nil
}

func (f *configurationFixture) ImportRecords(_ context.Context, _ iam.Principal, _ string, _ [][]records.Node, check *records.ImportCheck) error {
	f.writes++
	if check == nil || len(check.Rows) != 1 || check.Rows[0].ID != transferRecord {
		return records.ErrInvalid
	}
	return nil
}

func configurationRouter(t *testing.T) (*Router, *configurationFixture) {
	t.Helper()
	const path = "definition/objects/Deal.json"
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{path: {Data: []byte(transferObject)}})
	if err != nil {
		t.Fatal(err)
	}
	f := &configurationFixture{catalog: c.WithSourceFiles(map[string][]byte{path: []byte(transferObject)}), admin: true, update: true}
	rt := NewRouter(origin, Providers{
		Sessions: new(testIAM), Metadata: f, RecordAPI: &recordhttp.Handler{Repository: f},
		IsAdministrator: func(_ context.Context, p iam.Principal) (bool, error) {
			return f.admin && p.SubjectID == "account", nil
		},
		CanAccessResource: func(_ context.Context, p iam.Principal, ns, resource, action string) (bool, error) {
			return f.update && p.SubjectID == "account" && ns == "admin" && resource == "metadata" && action == "update", nil
		},
	})
	return rt, f
}

func configurationRequest(rt *Router, op, body string) *httptest.ResponseRecorder {
	cookie := rt.cookie(sessionCookie, "").Name + "=signed-in"
	return call(rt, "POST", transferRoot+op, body, "Origin", origin, "Cookie", cookie, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json")
}

func TestNativePrioritySource(t *testing.T) {
	rt, f := configurationRouter(t)
	id := metadata.FieldCatalogID("Task", "priority")
	const object = "definition/objects/Deal.json"
	catalog := metadata.CatalogDirectory + "/" + id + ".json"
	doc := []byte(`{"settings":{"priorityEnabled":true,"priorityField":"rank"},"fields":{"qty":{"type":"integer"},
		"rank":{"type":"enum","settings":{"defaultValue":"normal","optionSource":{"kind":"catalog","catalogId":"` + id + `"}}}}}`)
	files := fstest.MapFS{object: {Data: doc}}
	sources := map[string][]byte{object: doc}
	for _, customize := range []bool{false, true} {
		if customize {
			sources[catalog] = []byte(`{"key":"taskPriority","name":"Task · priority","options":["normal","later"]}`)
			files[catalog] = &fstest.MapFile{Data: sources[catalog]}
		}
		c, err := metadata.Load(resources.Factory(), files)
		if err != nil {
			t.Fatal(err)
		}
		f.catalog = c.WithSourceFiles(sources)
		w := configurationRequest(rt, "export", `{"objects":["Deal"],"records":{"Deal":["`+transferRecord+`"]}}`)
		var pack transfer.Package
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &pack) != nil || !strings.Contains(string(pack.Objects["Deal"]), id) ||
			!strings.Contains(string(pack.Objects["Deal"]), `"priorityField":"rank"`) || (pack.Catalogs[id] != nil) != customize {
			t.Fatal("unexpected priority source", w.Code, w.Body.String())
		}
	}
}

func TestNativeCatalogRoundTrip(t *testing.T) {
	const object = "definition/objects/Deal.json"
	id := metadata.FieldCatalogID("Deal", "rank")
	path := metadata.CatalogDirectory + "/" + id + ".json"
	doc := []byte(`{"fields":{"rank":{"type":"enum","settings":{"optionSource":{"kind":"catalog","catalogId":"` + id + `"}}}}}`)
	for _, tc := range []struct{ name, key, ru string }{
		{"legacy", "", ""},
		{"key", "dealRank", ""},
		{"names", "", "Ранг"},
		{"both", "dealRank", "Ранг"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rt, f := configurationRouter(t)
			list := metadata.OptionCatalog{Name: "Rank", Key: tc.key, Options: json.RawMessage(`["normal","later"]`)}
			if tc.ru != "" {
				list.Names = map[string]string{"ru": tc.ru, "en": "Rank"}
			}
			data, err := json.Marshal(list)
			if err != nil {
				t.Fatal(err)
			}
			c, err := metadata.Load(resources.Factory(), fstest.MapFS{object: {Data: doc}, path: {Data: data}})
			if err != nil {
				t.Fatal(err)
			}
			f.catalog = c.WithSourceFiles(map[string][]byte{object: doc, path: data})
			export := configurationRequest(rt, "export", `{"objects":["Deal"]}`)
			var pack transfer.Package
			var got metadata.OptionCatalog
			if export.Code != 200 || json.Unmarshal(export.Body.Bytes(), &pack) != nil || json.Unmarshal(pack.Catalogs[id], &got) != nil ||
				got.Key != tc.key || !maps.Equal(got.Names, list.Names) {
				t.Fatal("catalog export", export.Code, export.Body.String())
			}
			for _, selection := range []string{"", `,"keepExisting":["Deal"]`} {
				preview := configurationRequest(rt, "preview", `{"package":`+export.Body.String()+selection+"}")
				var review transfer.NativeReview
				if preview.Code != 200 || json.Unmarshal(preview.Body.Bytes(), &review) != nil || len(review.Conflicts) != 0 ||
					len(review.Objects)+len(review.Catalogs)+review.Records != 0 || f.writes != 0 {
					t.Fatal("expected unchanged preview", preview.Code, preview.Body.String())
				}
			}
		})
	}
}

func TestNativeTransferBrowser(t *testing.T) {
	rt, f := configurationRouter(t)
	post := func(op, body string, status int) string {
		t.Helper()
		w := configurationRequest(rt, op, body)
		if w.Code != status {
			t.Fatalf("%s: got %d %q, want %d", op, w.Code, w.Body.String(), status)
		}
		return w.Body.String()
	}
	raw := post("export", `{"objects":["Deal"],"records":{"Deal":["`+transferRecord+`"]}}`, 200)
	if f.exports != 1 || !strings.Contains(raw, `"format":"mpcrm.configuration"`) || !strings.Contains(raw, `"qty":9007199254740993`) {
		t.Fatal(raw)
	}
	prefix := `{"package":` + raw
	review := func(extra string) transfer.NativeReview {
		t.Helper()
		var got transfer.NativeReview
		if err := json.Unmarshal([]byte(post("preview", prefix+extra+"}", 200)), &got); err != nil {
			t.Fatal(err)
		}
		return got
	}
	f.matches = map[string][]records.DuplicateMatch{transferRecord: {{ID: transferRecord, Version: 1, Unique: true, Fields: []string{}}}}
	if got := review(""); got.Digest != "" || len(got.Conflicts) != 1 || len(got.Matches[transferRecord]) != 1 || f.writes != 0 {
		t.Fatal("duplicate preview", got)
	}
	f.matches = nil
	if got := review(`,"objects":["Deal"]`); got.Records != 0 || got.Digest == "" {
		t.Fatal("selecting only definitions", got)
	}
	clean := review("")
	if !validMetadataRevision(clean.Digest) || f.number != json.Number("9007199254740993") || f.writes != 0 || f.inspections != 2 {
		t.Fatal("clean preview", clean, f.number, f.inspections, f.writes)
	}
	apply := prefix + `,"digest":"` + clean.Digest + `"}`
	post("preview", apply, 400)
	post("apply", prefix+"}", 400)
	post("apply", prefix+`,"digest":"bad"}`, 400)
	post("apply", prefix+`,"digest":"`+previousRevision+`"}`, 409)
	if f.writes != 0 {
		t.Fatal("write without confirmation")
	}
	if result := post("apply", apply, 200); strings.Contains(result, `"digest"`) || f.writes != 1 {
		t.Fatal("wrong commit receipt", result, f.writes)
	}
	prefix = strings.Replace(prefix, `"type":"integer"`, `"type":"integer","settings":{"label":"Proposed"}`, 1)
	if got := review(""); got.Digest != "" || len(got.Conflicts) != 1 {
		t.Fatal("expected conflicting field definition", got)
	}
	if got := review(`,"keepExisting":["Deal"]`); got.Digest == "" || len(got.Conflicts) != 0 || f.writes != 1 {
		t.Fatal("expected explicit resolution without a second write", got)
	}
}

func TestNativeTransferGuards(t *testing.T) {
	rt, f := configurationRouter(t)
	cookie := rt.cookie(sessionCookie, "").Name + "=signed-in"
	for _, op := range []string{"export", "preview", "apply"} {
		if w := call(rt, "POST", transferRoot+op, "", "Origin", origin); w.Code != 401 {
			t.Fatal(op, "no session", w.Code)
		}
		if w := call(rt, "POST", transferRoot+op, "", "Origin", origin, "Cookie", cookie); w.Code != 403 {
			t.Fatal(op, "no CSRF", w.Code)
		}
		for _, rights := range [][2]bool{{false, true}, {true, false}} {
			f.admin, f.update = rights[0], rights[1]
			if w := configurationRequest(rt, op, "bad"); w.Code != 403 {
				t.Fatal(op, "body read before grants", w.Code)
			}
		}
		f.admin, f.update = true, true
		if w := call(rt, "POST", transferRoot+op, "{}", "Origin", origin, "Cookie", cookie, "X-CSRF-Token", "session-csrf", "Content-Type", "application/zip"); w.Code != 415 {
			t.Fatal(op, "wrong media type", w.Code)
		}
		if w := configurationRequest(rt, op+"?digest=x", "{}"); w.Code != 400 {
			t.Fatal(op, "query parameters accepted", w.Code)
		}
	}
	const pkg = `{"format":"mpcrm.configuration","version":1,"objects":{"Deal":{}},"records":[]}`
	for _, invalid := range []string{
		`{"package":` + pkg + `,"digest":""}`, `{"package":` + pkg + `,"objects":null}`,
		`{"package":` + pkg + `,"keepExisting":[null]}`, `{"package":` + pkg + `,"decisions":null}`,
		`{"package":` + pkg + `,"replacements":{"` + transferRecord + `":"create"}}`,
		`{"Package":` + pkg + `}`, `{"package":` + pkg + `,"unknown":true}`, `{"package":` + pkg + `}{}`,
		`{"package":` + strings.Replace(pkg, `"version":1`, `"version":1,"version":1`, 1) + `}`,
		`{"package":` + strings.Replace(pkg, `"records":[]`, `"records":[],"extra":{}`, 1) + `}`,
		`{"package":` + strings.Replace(pkg, `"records":[]`, `"records":[{"object":"Deal","id":"`+transferRecord+`","values":{"qty":2,"qty":3}}]`, 1) + `}`,
		`{"package":` + strings.Replace(pkg, `"records":[]`, `"records":[{"object":"Deal","id":"`+transferRecord+`","values":{},"version":0}]`, 1) + `}`,
	} {
		if w := configurationRequest(rt, "preview", invalid); w.Code != 400 {
			t.Fatal("invalid preview", invalid, w.Code)
		}
	}
	id := metadata.FieldCatalogID("Deal", "rank")
	for _, property := range []string{`"extra":true`, `"key":42`, `"names":"Rank"`, `"names":{"en":false}`} {
		body := `{"package":{"format":"mpcrm.configuration","version":1,"objects":{"Deal":` + transferObject +
			`},"records":[],"catalogs":{"` + id + `":{"name":"Rank","options":["normal"],` + property + `}}}}`
		if w := configurationRequest(rt, "preview", body); w.Code != 400 {
			t.Fatal("invalid catalog property", property, w.Code)
		}
	}
	if w := configurationRequest(rt, "export", strings.Repeat(" ", 1<<20)+"{}"); w.Code != 413 {
		t.Fatal("oversized selection", w.Code)
	}
	if w := configurationRequest(rt, "preview", `{"package":{`+strings.Repeat(" ", transfer.NativeMaxBytes)+`}}`); w.Code != 413 {
		t.Fatal("oversized package", w.Code)
	}
	if f.exports+f.inspections+f.writes != 0 {
		t.Fatal("malformed requests reached repository")
	}
}

func TestNativeTransferDiagnostics(t *testing.T) {
	rt, f := configurationRouter(t)
	id := metadata.FieldCatalogID("Deal", "rank")
	prefix := `{"package":{"format":"mpcrm.configuration","version":1,"objects":{"Deal":` + transferObject +
		`},"records":[],"catalogs":{"` + id + `":{"name":"Rank","options":["normal"],`
	for _, tc := range []struct{ property, path, code string }{
		{`"extra":"secret"`, "/extra", "unknown_property"},
		{`"key":"secret!"`, "/key", "invalid_catalog_key"},
		{`"names":{"ru":false}`, "/names", "invalid_catalog_names"},
		{`"names":{"secret":"value"}`, "/names", "invalid_catalog_names"},
	} {
		for _, op := range []string{"preview", "apply"} {
			body := prefix + tc.property + "}}}"
			if op == "apply" {
				body += `,"digest":"` + previousRevision + `"`
			}
			w := configurationRequest(rt, op, body+"}")
			var got struct{ Issues []records.FieldError }
			if w.Code != 400 || json.Unmarshal(w.Body.Bytes(), &got) != nil || len(got.Issues) != 1 ||
				got.Issues[0].Path != "/catalogs/"+id+tc.path || got.Issues[0].Code != tc.code || strings.Contains(w.Body.String(), "secret") {
				t.Fatalf("%s: expected safe %s diagnostic, got %d %s", op, tc.code, w.Code, w.Body.String())
			}
		}
	}
	if f.writes+f.inspections != 0 {
		t.Fatal("invalid package reached repository")
	}
}

func TestNativeTransferObjectDiagnostics(t *testing.T) {
	rt, f := configurationRouter(t)
	preview := func(object, selection string) transfer.NativeReview {
		t.Helper()
		body := `{"package":{"format":"mpcrm.configuration","version":1,"objects":{"Deal":` + object + `},"records":[]}` + selection + "}"
		w := configurationRequest(rt, "preview", body)
		var review transfer.NativeReview
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &review) != nil || review.Digest != "" {
			t.Fatal("expected unresolved preview", w.Code, w.Body.String())
		}
		return review
	}
	got := preview(`{"fields":{"qty":{"type":"date"}}}`, `,"keepExisting":["Deal"]`)
	if len(got.Conflicts) != 1 || got.Conflicts[0] != (transfer.Conflict{Object: "Deal", Path: "/fields/qty", Code: "incompatible_definition"}) {
		t.Fatal("incompatible field", got)
	}
	if f.writes+f.inspections != 0 {
		t.Fatal("incompatible configuration reached repository")
	}
}

func TestNativePackageSelectionIssues(t *testing.T) {
	rt, f := configurationRouter(t)
	for _, tc := range []struct{ object, selection, path, code string }{
		{`{"extra":"secret"}`, "", "/extra", "unknown_property"},
		{transferObject, `,"keepExisting":["Missing"]`, "/keepExisting", "incompatible_mapping"},
		{transferObject, `,"decisions":{"` + transferRecord + `":"secret"}`, "/decisions", "incompatible_mapping"},
		{transferObject, `,"objects":["Missing"]`, "/objects", "incompatible_mapping"},
		{transferObject, `,"replacements":{"` + transferRecord + `":"` + transferRecord + `"}`, "/replacements", "incompatible_mapping"},
	} {
		body := `{"package":{"format":"mpcrm.configuration","version":1,"objects":{"Deal":` + tc.object + `},"records":[]}` + tc.selection + "}"
		w := configurationRequest(rt, "preview", body)
		var got struct{ Issues []records.FieldError }
		if w.Code != 400 || json.Unmarshal(w.Body.Bytes(), &got) != nil || len(got.Issues) != 1 ||
			got.Issues[0].Path != tc.path || got.Issues[0].Code != tc.code || strings.Contains(w.Body.String(), "secret") {
			t.Fatal("expected addressed package issue", w.Code, w.Body.String())
		}
	}
	if f.writes+f.inspections != 0 {
		t.Fatal("invalid selection reached repository")
	}
}

func TestNativeRoleSelectionNeverWidensInvalidScope(t *testing.T) {
	rt, _ := configurationRouter(t)
	const prefix = `{"package":{"format":"mpcrm.configuration","version":1,"objects":{"Deal":{}},"records":[],"roles":{"` + transferRecord + `":{"name":"Seller","key":"seller","permissions":{}}}},"roles":{"` + transferRecord + `":{"action":"create",`
	for _, scope := range []string{`"permissions":null`, `"fields":null`, `"fields":{"/objects/Deal/read":null}`, `"permissions":[],"Permissions":null`} {
		if reply := configurationRequest(rt, "preview", prefix+scope+"}}}"); reply.Code != 400 {
			t.Fatal(scope, reply.Code)
		}
	}
}

func TestNativeRejectsMissingSource(t *testing.T) {
	rt, fixture := configurationRouter(t)
	fixture.catalog = fixture.catalog.WithSourceFiles(map[string][]byte{})
	if res := configurationRequest(rt, "export", `{"objects":["Deal"]}`); res.Code != 503 {
		t.Fatal(res.Code)
	}
}

func TestNativePartialDefinitionMatches(t *testing.T) {
	rt, _ := configurationRouter(t)
	resp := configurationRequest(rt, "preview", `{"choices":{},"package":{"format":"mpcrm.configuration","version":1,"objects":{"Deal":{"fields":{"qty":{}}}},"records":[]}}`)
	var review transfer.NativeReview
	if resp.Code != 200 || json.Unmarshal(resp.Body.Bytes(), &review) != nil || len(review.Differences) != 0 {
		t.Fatal(resp.Code, resp.Body.String())
	}
}

func TestNativeTransferRequiresUTF8(t *testing.T) {
	request := httptest.NewRequest("POST", "/", strings.NewReader("{\"message\":\"\xff\"}"))
	request.Header.Set("Content-Type", "application/json")
	if _, _, err := readTransferBody(httptest.NewRecorder(), request, 1024); err == nil {
		t.Fatal("accepted malformed JSON string")
	}
}
