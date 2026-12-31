package web

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/diagnostics"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/iam"
	"mpcrm/resources"
)

func TestAdminMetadataRequiresAnAuthenticatedSession(t *testing.T) {
	h := NewRouter(origin, Providers{Sessions: new(testIAM)})
	for _, method := range []string{"GET", "POST"} {
		w := call(h, method, "/admin/metadata", "", "Origin", origin)
		if w.Code != http.StatusUnauthorized {
			t.Errorf("%s without session: status %d, want 401", method, w.Code)
		}
	}
}

var previousRevision = strings.Repeat("a", 64)
var savedRevision = strings.Repeat("b", 64)

const adminPath = "/admin/metadata"

type metadataSpy struct {
	views, submits int
	err            error
	expected       string
	objects        map[string]json.RawMessage
	retypes        []metadata.RetypeConfirmation
}

func (s *metadataSpy) View(context.Context) (metadata.ManagerView, error) {
	s.views++
	return metadata.ManagerView{Revision: previousRevision}, s.err
}
func (s *metadataSpy) SubmitAs(_ context.Context, _ iam.Principal, expected string, objects map[string]json.RawMessage, retypes ...metadata.RetypeConfirmation) (string, error) {
	s.submits++
	s.expected, s.objects, s.retypes = expected, objects, retypes
	return savedRevision, s.err
}

type previewMetadata struct {
	metadataSpy
	current *metadata.Catalog
}

func (s *previewMetadata) Snapshot() *metadata.Catalog { return s.current }
func (s *previewMetadata) View(context.Context) (metadata.ManagerView, error) {
	return s.current.ManagerEditView(), nil
}
func (s *previewMetadata) PreviewObjects(_ context.Context, _ string, objects map[string]json.RawMessage) (*metadata.Catalog, error) {
	return metadata.LoadChanges(resources.Factory(), nil, objects, nil)
}

func TestAdminMetadataObjectDeletionPreview(t *testing.T) {
	catalog, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Deal.json": {Data: []byte(`{}`)},
		"definition/objects/Task.json": {Data: []byte(`{"fields":{"note":{"type":"short_text"}},"settings":{"taskFieldScopes":{"note":"list:67889104-4ac7-4216-b87f-55f66b61788f"}}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	service := &previewMetadata{current: catalog}
	for _, admin := range []bool{false, true} {
		h := NewRouter(origin, Providers{
			Sessions: new(testIAM), Metadata: service,
			CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) { return true, nil },
			IsAdministrator:   func(context.Context, iam.Principal) (bool, error) { return admin, nil },
		})
		cookie := h.cookie(sessionCookie, "").Name + "=signed-in"
		get := call(h, "GET", adminPath, "", "Cookie", cookie)
		if strings.Contains(get.Body.String(), "67889104-4ac7-4216-b87f-55f66b61788f") != admin ||
			strings.Contains(get.Body.String(), `"overrideSource"`) != admin {
			t.Errorf("incorrect factory edit source visibility for admin=%v", admin)
		}
		var view metadata.ManagerView
		if get.Code != 200 || json.Unmarshal(get.Body.Bytes(), &view) != nil ||
			!slices.ContainsFunc(view.Objects, func(object metadata.ManagerObjectView) bool {
				return object.Key == "Deal" && slices.ContainsFunc(object.Properties, func(p metadata.ManagerProperty) bool {
					return p.Path == "/settings/deleted" && p.Editable == admin
				})
			}) {
			t.Errorf("incorrect object deletion hint for admin=%v", admin)
		}
		body := fmt.Sprintf(`{"revision":%q,"objects":{"Deal":{"settings":{"deleted":true}}}}`, catalog.Digest())
		w := call(h, "POST", adminPath+"/preview", body, "Cookie", cookie, "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json")
		if admin && w.Code != 200 || !admin && w.Code != 403 || service.submits != 0 {
			t.Fatalf("admin=%v status=%d body=%s", admin, w.Code, w.Body)
		}
	}
}

func TestKanbanRoutesRequireAdministrator(t *testing.T) {
	const fields = `"fields":{"status":{"type":"enum","settings":{"options":["open","completed"]}}}`
	const columns = `"kanbanColumns":[{"field":"status","key":"open","disabledTargets":["completed"]}]`
	catalog, err := metadata.LoadChanges(resources.Factory(), nil, map[string]json.RawMessage{
		"Deal": json.RawMessage(`{` + fields + `,"settings":{` + columns + `}}`),
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, admin := range []bool{false, true} {
		h := NewRouter(origin, Providers{
			Sessions: new(testIAM), Metadata: &previewMetadata{current: catalog},
			CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) { return true, nil },
			IsAdministrator:   func(context.Context, iam.Principal) (bool, error) { return admin, nil },
		})
		cookie := h.cookie(sessionCookie, "").Name + "=signed-in"
		for _, tc := range []struct {
			change    string
			adminOnly bool
		}{
			{`"Task":{"settings":{` + columns + `}}`, true},
			{`"Deal":{` + fields + `}`, true},
			{`"Deal":{` + fields + `,"settings":{"kanbanColumns":[{"field":"status","key":"completed","disabledTargets":["open"]}]}}`, true},
			{`"Deal":{` + fields + `,"settings":{"label":"Order","kanbanColumns":[{"key":"open","field":"status","disabledTargets":["completed"]}]}}`, false},
		} {
			body := fmt.Sprintf(`{"revision":%q,"objects":{%s}}`, catalog.Digest(), tc.change)
			w := call(h, "POST", adminPath+"/preview", body, "Cookie", cookie, "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json")
			want := 200
			if tc.adminOnly && !admin {
				want = 403
			}
			if w.Code != want {
				t.Fatalf("admin=%v change=%s status=%d want=%d", admin, tc.change, w.Code, want)
			}
		}
	}
}

func TestAdminMetadataGETAndSingleExplicitSave(t *testing.T) {
	service := new(metadataSpy)
	var grants int
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: service, CanAccessResource: func(_ context.Context, p iam.Principal, namespace, resource, action string) (bool, error) {
		if resource == "catalogs" || resource == "localization" {
			return action == "read", nil
		}
		grants++
		if p.SubjectID != "account" || p.KeyID != "" || namespace != "admin" || resource != "metadata" || (grants == 1 && action != "read") || (grants == 2 && action != "update") {
			t.Fatal("wrong principal", p)
		}
		return true, nil
	}})
	cookie := h.cookie(sessionCookie, "").Name + "=signed-in"
	w := call(h, "GET", adminPath, "", "Cookie", cookie)
	if w.Code != 200 || !strings.Contains(w.Body.String(), previousRevision) || grants != 1 || service.views != 1 || service.submits != 0 {
		t.Fatal(w.Code, w.Body.String(), grants, service)
	}
	// The full batch reaches one save operation without losing an exact JSON integer.
	body := fmt.Sprintf(`{"revision":%q,"objects":{"Deal":{"settings":{"counter":9007199254740993}},"Note":{}}}`, previousRevision)
	w = call(h, "POST", adminPath, body, "Cookie", cookie, "Referer", origin+"/app", "X-CSRF-Token", "session-csrf", "Content-Type", "application/json")
	if w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"revision":"`+savedRevision+`"}` || grants != 2 || service.views != 1 || service.submits != 1 || service.expected != previousRevision || len(service.objects) != 2 || string(service.objects["Deal"]) != `{"settings":{"counter":9007199254740993}}` {
		t.Fatal(w.Code, w.Body.String(), grants, service)
	}
}

func TestAdminMetadataGuardsBeforeServiceOrBody(t *testing.T) {
	for _, tc := range []struct {
		name, method string
		headers      []string
		permission   bool
		unavailable  bool
		want         int
	}{
		{"ordinary reader", "GET", nil, false, false, 403},
		{"ordinary writer", "POST", []string{"Origin", origin, "X-CSRF-Token", "session-csrf"}, false, false, 403},
		{"permission provider unavailable", "GET", nil, false, true, 503},
		{"no csrf", "POST", []string{"Origin", origin}, true, false, 403},
		{"multiple csrf headers", "POST", []string{"Origin", origin, "X-CSRF-Token", "session-csrf", "X-CSRF-Token", "session-csrf"}, true, false, 403},
		{"untrusted origin", "POST", []string{"Origin", "https://elsewhere.test", "X-CSRF-Token", "session-csrf"}, true, false, 403},
		{"bearer header", "GET", []string{"Authorization", "Bearer ignored"}, true, false, 401},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := new(metadataSpy)
			h := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: svc, CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) {
				if tc.unavailable {
					return true, errors.New("private marker")
				}
				return tc.permission, nil
			}})
			headers := append([]string{"Cookie", h.cookie(sessionCookie, "").Name + "=signed-in"}, tc.headers...)
			w := call(h, tc.method, adminPath, `malformed`, headers...)
			if w.Code != tc.want || svc.submits != 0 || svc.views != 0 || strings.Contains(w.Body.String(), "private marker") {
				t.Fatal(w.Code, w.Body.String(), svc)
			}
		})
	}
	for _, p := range []Providers{
		{Sessions: new(testIAM), Metadata: new(metadataSpy)},
		{Sessions: new(testIAM), CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) { return true, nil }},
	} {
		h := NewRouter(origin, p)
		if w := call(h, "GET", adminPath, "", "Cookie", h.cookie(sessionCookie, "").Name+"=signed-in"); w.Code != 503 {
			t.Fatal("missing provider", w.Code)
		}
	}
}
func TestAdminMetadataRejectsMalformedBatches(t *testing.T) {
	service := new(metadataSpy)
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: service, CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) { return true, nil }})
	prefix := `{"revision":"` + previousRevision + `","objects":`
	for _, tc := range []struct {
		name, body, media string
		want              int
	}{
		{"unknown member", prefix + `{"Foo":{}},"other":true}`, "application/json", 400},
		{"duplicate key", prefix + `{"Foo":{"key":1,"key":2}}}`, "application/json", 400},
		{"duplicate object", prefix + `{"Foo":{},"Foo":{}}}`, "application/json", 400},
		{"invalid key", prefix + `{"../Foo":{}}}`, "application/json", 400},
		{"null options", prefix + `{"Foo":{}},"catalogOptions":null}`, "application/json", 400},
		{"invalid option catalog", prefix + `{"Foo":{}},"catalogOptions":{"invalid":[]}}`, "application/json", 400},
		{"option catalog with null list", prefix + `{"Foo":{}},"catalogOptions":{"11111111-1234-4123-a123-123456789012":null}}`, "application/json", 400},
		{"background options", prefix + `{"Foo":{}},"catalogOptions":{"11111111-1234-4123-a123-123456789012":[]},"background":true}`, "application/json", 400},
		{"empty batch", prefix + `{}}`, "application/json", 400},
		{"null document", prefix + `{"Foo":null}}`, "application/json", 400},
		{"bad revision", `{"revision":"bad","objects":{"Foo":{}}}`, "application/json", 400},
		{"missing revision", `{"objects":{"Foo":{}}}`, "application/json", 400},
		{"trailing input", prefix + `{"Foo":{}}} true`, "application/json", 400},
		{"wrong media", prefix + `{"Foo":{}}}`, "text/plain", 415},
		{"oversized", strings.Repeat(" ", (1<<20)+1), "application/json", 413},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := call(h, "POST", adminPath, tc.body, "Cookie", h.cookie(sessionCookie, "").Name+"=signed-in", "Origin", origin, "Content-Type", tc.media, "X-CSRF-Token", "session-csrf")
			if w.Code != tc.want || service.submits != 0 {
				t.Fatal(w.Code, w.Body.String(), service.submits)
			}
		})
	}
}
func TestAdminMetadataPublicationFailuresNeverExposeDiagnostics(t *testing.T) {
	service := new(metadataSpy)
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: service, CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) { return true, nil }})
	invalidType := metadata.InvalidSetting("invalid_type", map[string]any{"expected": "boolean"}, errors.New("private marker"))
	located := func(object string) error {
		return errors.Join(metadata.ErrInvalidChange, metadata.AtObjectSource(object, metadata.AtSourcePath("/fields/state/settings/options/0/active", invalidType)))
	}
	for _, tc := range []struct {
		err     error
		want    int
		details bool
	}{
		{metadata.ErrInvalidChange, 400, false}, {metadata.ErrChangeForbidden, 403, false}, {metadata.ErrRevisionConflict, 409, false}, {errors.New("database failure"), 503, false},
		{located("Foo"), 400, true}, {located("PrivateObject"), 400, false},
	} {
		service.err = fmt.Errorf("private marker: %w", tc.err)
		w := call(h, "POST", adminPath, `{"revision":"`+previousRevision+`","objects":{"Foo":{}}}`, "Origin", origin, "Content-Type", "application/json", "Cookie", h.cookie(sessionCookie, "").Name+"=signed-in", "X-CSRF-Token", "session-csrf")
		if w.Code != tc.want || strings.Contains(w.Body.String(), "private marker") || strings.Contains(w.Body.String(), "PrivateObject") || strings.Contains(w.Body.String(), savedRevision) {
			t.Fatal(w.Code, w.Body.String())
		}
		var problem struct {
			Issues []metadata.ChangeIssue `json:"issues"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &problem); err != nil || tc.details != (len(problem.Issues) == 1) {
			t.Fatalf("unexpected issue response: %s (%v)", w.Body.String(), err)
		}
		if tc.details {
			issue := problem.Issues[0]
			if issue.Object != "Foo" || issue.Field != "state" || issue.Path != "/fields/state/settings/options/0/active" ||
				issue.Code != "invalid_type" || issue.Params["expected"] != "boolean" {
				t.Fatalf("unexpected issue: %+v", issue)
			}
		}
	}
}

func TestAdminMetadataRetypeEnvelope(t *testing.T) {
	svc := new(metadataSpy)
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: svc, CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) { return true, nil }})
	send := func(confirmations string) int {
		body := fmt.Sprintf(`{"revision":%q,"objects":{"Deal":{}},"retypes":%s}`, previousRevision, confirmations)
		return call(h, "POST", adminPath, body, "Cookie", h.cookie(sessionCookie, "").Name+"=signed-in", "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json").Code
	}
	const entry = `{"object":"Deal","field":"total","from":"decimal","to":"text","irreversible":true}`
	const good = "[" + entry + "]"
	for _, bad := range []string{"[]", "null", entry, "[" + entry + "," + entry + "]", strings.Replace(good, "true", "false", 1), strings.Replace(good, "Deal", "Other", 1), strings.Replace(good, "true", `true,"extra":1`, 1)} {
		if send(bad) != 400 || svc.submits != 0 {
			t.Fatal("accepted invalid confirmation", bad)
		}
	}
	want := metadata.RetypeConfirmation{Object: "Deal", Field: "total", From: "decimal", To: "text", Irreversible: true}
	if send(good) != 200 || svc.submits != 1 || len(svc.retypes) != 1 || svc.retypes[0] != want || string(svc.objects["Deal"]) != "{}" {
		t.Fatal(svc)
	}
}

type schemaQueueSpy struct {
	metadataSpy
	job jobs.Job
}

func (s *schemaQueueSpy) QueueAs(_ context.Context, actor iam.Principal, expected string, objects map[string]json.RawMessage) (jobs.Job, error) {
	s.expected, s.objects = expected, objects
	s.job = jobs.Job{ID: webJobID, SubjectID: actor.SubjectID, Group: bulk.Group, Kind: publication.SchemaPlanKind, State: "queued", Payload: json.RawMessage(`{"private":true}`)}
	return s.job, nil
}

func TestAdminMetadataBackgroundPublication(t *testing.T) {
	service := new(schemaQueueSpy)
	repo := new(jobFixture)
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: service, Jobs: JobServices{Repository: repo}, CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) { return true, nil }})
	cookie := h.cookie(sessionCookie, "").Name + "=signed-in"
	for _, tc := range []struct {
		fragment string
		status   int
	}{{`"background":null`, 400}, {`"background":true,"retypes":[]`, 400}, {`"background":"yes"`, 400}, {`"background":true`, 202}} {
		body := fmt.Sprintf(`{"revision":%q,"objects":{"Foo":{}},%s}`, previousRevision, tc.fragment)
		w := call(h, "POST", adminPath, body, "Cookie", cookie, "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json")
		if w.Code != tc.status || service.submits != 0 || strings.Contains(w.Body.String(), "private") {
			t.Fatal(w.Code, w.Body.String())
		}
		if w.Code != 202 {
			if service.expected != "" {
				t.Fatal("invalid request reached worker")
			}
			continue
		}
		if w.Header().Get("Location") != "/api/web/jobs/"+webJobID || service.expected != previousRevision || len(service.objects) != 1 || service.job.SubjectID != "account" || !strings.Contains(w.Body.String(), `"state":"queued"`) {
			t.Fatal(w.Header(), w.Body.String())
		}
	}
	repo.run = service.job
	w := call(h, "GET", "/jobs/"+webJobID, "", "Cookie", cookie)
	if w.Code != 200 || !strings.Contains(w.Body.String(), publication.SchemaPlanKind) || strings.Contains(w.Body.String(), "private") {
		t.Fatal(w.Code, w.Body.String())
	}
	if w := call(h, "GET", "/jobs/"+webJobID+"/result", "", "Cookie", cookie); w.Code != 404 {
		t.Fatal(w.Code, w.Body.String())
	}
	repo.run.SubjectID = "other"
	if w := call(h, "GET", "/jobs/"+webJobID, "", "Cookie", cookie); w.Code != 404 {
		t.Fatal(w.Code, w.Body.String())
	}
}

type optionCatalogSpy struct {
	metadataSpy
	id   string
	data json.RawMessage
}

func (s *optionCatalogSpy) SubmitCatalogAs(_ context.Context, actor iam.Principal, expected, id string, raw json.RawMessage) (string, error) {
	s.id, s.data, s.expected = id, raw, expected
	return savedRevision, s.err
}

func TestIndependentCatalogSave(t *testing.T) {
	service := new(optionCatalogSpy)
	allowed := true
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: service, CanAccessResource: func(_ context.Context, p iam.Principal, namespace, resource, action string) (bool, error) {
		return allowed && p.SubjectID == "account" && namespace == "admin" && resource == "catalogs" && action == "update", nil
	}})
	const id = "0e12881a-f3c5-4982-9bbc-a3502c2ae46b"
	save := func(token, body string) int {
		return call(h, "PUT", adminPath+"/catalogs", body, "Origin", origin, "Cookie", h.cookie(sessionCookie, "").Name+"=signed-in", "X-CSRF-Token", token, "Content-Type", "application/json").Code
	}
	const token = "session-csrf"
	input := fmt.Sprintf(`{"revision":%q,"id":%q,"key":"regions","name":"Region","options":[]}`, previousRevision, id)
	if save("", input) != 403 || save(token, strings.Replace(input, id, metadata.TagCatalogID, 1)) != 400 || save(token, strings.Replace(input, `"id":`, `"owner":"Deal","id":`, 1)) != 400 {
		t.Fatal("invalid catalog request accepted")
	}
	allowed = false
	if save(token, input) != 403 || service.id != "" {
		t.Fatal("missing catalogs.update grant")
	}
	allowed = true
	if save(token, input) != 200 || service.expected != previousRevision || service.id != id || string(service.data) != `{"key":"regions","name":"Region","options":[]}` || service.submits != 0 {
		t.Fatal(service)
	}
	for _, invalid := range []string{`"key":"Region",`, `"key":false,`, `"multiUse":true,`} {
		if save(token, strings.Replace(input, `"key":"regions",`, invalid, 1)) != 400 {
			t.Fatal("invalid catalog key or read-only property accepted", invalid)
		}
	}
	service.err = metadata.ErrRevisionConflict
	if save(token, input) != 409 {
		t.Fatal("missing edit conflict")
	}
}

func TestMetadataReportsAllSubmittedSettingsWithOneEvent(t *testing.T) {
	service := new(metadataSpy)
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: service, CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) { return true, nil }})
	bad := func(object, path string) error {
		return metadata.AtObjectSource(object, metadata.AtSourcePath(path, metadata.InvalidSetting("invalid_type", nil, errors.New("private cause"))))
	}
	service.err = fmt.Errorf("private: %w", errors.Join(metadata.ErrInvalidChange, bad("Foo", "/fields/name/settings/required"), bad("Hidden", "/fields/secret"), bad("Foo", "/fields/due/settings/required")))
	w := call(h, "POST", adminPath, `{"revision":"`+previousRevision+`","objects":{"Foo":{}}}`, "Origin", origin, "Content-Type", "application/json", "Cookie", h.cookie(sessionCookie, "").Name+"=signed-in", "X-CSRF-Token", "session-csrf")
	var problem struct {
		Diagnostic diagnostics.Event
		Issues     []metadata.ChangeIssue
	}
	if w.Code != 400 || json.Unmarshal(w.Body.Bytes(), &problem) != nil || strings.Contains(w.Body.String(), "private") || strings.Contains(w.Body.String(), "Hidden") || strings.Contains(w.Body.String(), "secret") {
		t.Fatal(w.Body.String())
	}
	event := problem.Diagnostic
	if len(problem.Issues) != 2 || len(event.Reasons) != 2 || event.EventID == "" || w.Header().Get(recordhttp.EventHeader) != event.EventID {
		t.Fatal(w.Body.String())
	}
	for i, name := range []string{"name", "due"} {
		r := event.Reasons[i]
		if r.Code != "invalid_type" || r.Target.Scope != "metadata" || r.Target.ObjectKey != "Foo" || !slices.Equal(r.Target.Path, []string{"fields", name, "settings", "required"}) {
			t.Fatal(r)
		}
	}
}

func TestAdminMetadataHidesPrivateWorkflowLocation(t *testing.T) {
	{
		issue := metadata.InvalidSetting("archive_dependency", map[string]any{"kind": "workflow", "location": "Secret graph · hiddenKey · step"}, metadata.ErrInvalidChange)
		service := &metadataSpy{err: metadata.AtObjectSource("Foo", metadata.AtSourcePath("/fields/price", issue))}
		h := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: service, CanAccessResource: func(_ context.Context, _ iam.Principal, _ string, section, _ string) (bool, error) {
			return section != "automations", nil
		}})
		w := call(h, "POST", adminPath, `{"revision":"`+previousRevision+`","objects":{"Foo":{}}}`, "Cookie", h.cookie(sessionCookie, "").Name+"=signed-in", "Origin", origin, "Content-Type", "application/json", "X-CSRF-Token", "session-csrf")
		if w.Code != 400 || !strings.Contains(w.Body.String(), "archive_dependency") || !strings.Contains(w.Body.String(), "price") || strings.Contains(w.Body.String(), "hiddenKey") {
			t.Fatal(w.Code, w.Body.String())
		}
	}
}
