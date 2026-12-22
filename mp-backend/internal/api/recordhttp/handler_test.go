package recordhttp

import (
	"bytes"
	"context"
	"errors"
	"log"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/resources"
)

type relationStore struct {
	records.Repository
	row records.Row
}

func (s relationStore) GetWithImages(context.Context, iam.Principal, string, string, records.ImageOptions, ...string) (records.Row, error) {
	return s.row, nil
}

func (s relationStore) ChangeLink(context.Context, iam.Principal, string, string, string, records.Ref, bool, int64) (records.Row, error) {
	return s.row, nil
}

func TestUnlinkRepresentation(t *testing.T) {
	catalog, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Invoice.json": {Data: []byte(`{"fields":{"payers":{"type":"relation_many"}},"relations":{"payers":{"targets":["User"]}}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	id := records.NewID()
	store := relationStore{row: records.Row{
		ID: id, Version: 4, Avatar: &fieldtypes.ImageVariant{ID: records.NewID()},
		Values:         map[string]any{"payers": []any{}, "name": "Invoice"},
		RelationAccess: map[string]records.RelationAccess{"createdBy": {CanOpen: true}},
	}}
	h := Handler{Repository: store, Snapshot: func() *metadata.Catalog { return catalog }}
	path := "/records/Invoice/" + id + "/relations/payers/User/" + records.NewID() + "?version=3"
	for _, tc := range []struct {
		prefer []string
		status int
	}{
		{nil, 204},
		{[]string{"return=representation"}, 200},
		{[]string{"wait=1", `handling=lenient, RETURN = "representation"; extra=true`}, 200},
		{[]string{"return=minimal, return=representation"}, 204},
		{[]string{`other="value, return=representation, value"`}, 204},
	} {
		r := httptest.NewRequest("DELETE", path, nil)
		for _, preference := range tc.prefer {
			r.Header.Add("Prefer", preference)
		}
		route, _ := Match(r.URL.Path)
		w := httptest.NewRecorder()
		result, err := h.Execute(w, r, iam.Principal{}, route)
		if err != nil || result.Status != tc.status {
			t.Errorf("Prefer %q: status %d, want %d, error %v", tc.prefer, result.Status, tc.status, err)
			continue
		}
		if tc.status == 204 {
			if result.Body != nil || w.Header().Get("Preference-Applied") != "" {
				t.Errorf("Prefer %q: unexpected representation", tc.prefer)
			}
			continue
		}
		row := result.Body.(records.Row)
		if w.Header().Get("Preference-Applied") != "return=representation" || w.Header().Get("Access-Control-Expose-Headers") != "Preference-Applied" ||
			row.ID != id || row.Version != 4 ||
			len(row.Values) != 1 || row.Values["payers"] == nil || len(row.RelationAccess) != 0 || row.Avatar != nil {
			t.Errorf("Prefer %q: unexpected unlink response %+v, %v", tc.prefer, row, w.Header())
		}
	}
}

func TestRelationOmitsSourceImages(t *testing.T) {
	catalog, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Invoice.json": {Data: []byte(`{"fields":{"payer":{"type":"relation"}},"relations":{"payer":{"targets":["User"]}}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	image := &fieldtypes.ImageVariant{ID: records.NewID(), Width: 100, Height: 100}
	store := relationStore{row: records.Row{
		Avatar:         &fieldtypes.ImageVariant{ID: records.NewID()},
		Cover:          &fieldtypes.ImageVariant{ID: records.NewID()},
		Values:         map[string]any{"payerName": "Sam", "name": "Invoice"},
		RelationAccess: map[string]records.RelationAccess{"payer": {Avatar: image}, "createdBy": {CanOpen: true}},
	}}
	h := Handler{Repository: store, Snapshot: func() *metadata.Catalog { return catalog }}
	r := httptest.NewRequest("GET", "/records/Invoice/"+records.NewID()+"/relations/payer", nil)
	route, _ := Match(r.URL.Path)
	result, err := h.Execute(httptest.NewRecorder(), r, iam.Principal{}, route)
	if err != nil {
		t.Fatal(err)
	}
	row := result.Body.(records.Row)
	if row.Avatar != nil || row.Cover != nil || len(row.Values) != 1 || row.Values["payerName"] != "Sam" ||
		len(row.RelationAccess) != 1 || row.RelationAccess["payer"].Avatar != image {
		t.Fatalf("unexpected relation projection: %+v", row)
	}
}

func TestRecordRoutesAndStrictCommands(t *testing.T) {
	for path, want := range map[string]string{"/records/Invoice/query": "POST", "/search": "POST", "/records/Invoice": "GET, POST", "/records/Invoice/drafts": "POST", "/records/Invoice/7fe7314b-e496-45d2-8b2f-b60e445db0d1": "GET, PATCH, DELETE", "/records/Invoice/7fe7314b-e496-45d2-8b2f-b60e445db0d1/relations/tags": "GET, PUT, DELETE", "/records/Invoice/admin": "", "/records/Invoice/drafts/": ""} {
		r, ok := Match(path)
		if (ok && r.Methods != want) || (!ok && want != "") {
			t.Errorf("%s matched %+v", path, r)
		}
	}
	for _, body := range []string{`{"values":{},"id":null}`, `{"values":{},"version":1}`, `{"values":{"name":"x","name":"y"}}`, `{"values":{},"related":[{"object":"Thing","id":4,"values":{}}]}`} {
		req := httptest.NewRequest("POST", "/records/Invoice", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if _, err := readChange(httptest.NewRecorder(), req, Route{Object: "Invoice"}, false); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %s: %v", body, err)
		}
	}
	revision := strings.Repeat("a", 64)
	for _, tc := range []struct{ object, resolution string }{
		{"TaskList", `{"revision":"` + revision + `"}`},
		{"TaskList", `{"revision":"` + revision + `","assigneeId":""}`},
		{"TaskList", `{"revision":"invalid","assigneeId":null}`},
		{"TaskList", `{"revision":"` + revision + `","assigneeId":null,"rebookings":{}}`},
		{"TaskList", `{"revision":"` + revision + `","assigneeId":"` + records.NewID() + `","rebookings":{"` + records.NewID() + `":{}}}`},
		{"Invoice", `{"revision":"` + revision + `","assigneeId":null}`},
	} {
		body := `{"version":1,"values":{},"assignmentResolution":` + tc.resolution + `}`
		req := httptest.NewRequest("PATCH", "/records/"+tc.object+"/"+records.NewID(), strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if _, err := readChange(httptest.NewRecorder(), req, Route{Object: tc.object}, false); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %s on %s: %v", body, tc.object, err)
		}
	}
}

type restoreStore struct {
	records.Repository
	records.TrashRepository
	preview, committed records.Row
}

func (s *restoreStore) PreviewLifecycleWithValues(_ context.Context, _ iam.Principal, object, id, action string, version int64, values map[string]any) (records.LifecyclePreview, error) {
	if object != "Order" || action != "restore" {
		return records.LifecyclePreview{}, records.ErrUnavailable
	}
	s.preview = records.Row{ID: id, Version: version, Values: values}
	return records.LifecyclePreview{Total: 1, Counts: map[string]int{object: 1}}, nil
}

func (s *restoreStore) RestoreWithValues(_ context.Context, _ iam.Principal, object, id string, version int64, values map[string]any) (records.Row, error) {
	if object != "Order" {
		return records.Row{}, records.ErrUnavailable
	}
	s.committed = records.Row{ID: id, Version: version, Values: values}
	return records.Row{ID: id, Version: version + 1, Values: values}, nil
}

func TestRestoreCorrectionCommands(t *testing.T) {
	id := records.NewID()
	preview := "/records/Order/" + id + "/lifecycle-preview"
	restore := "/records/Order/trash/" + id + "/restore"
	store := &restoreStore{}
	h := Handler{Repository: store}
	call := func(path, body string) (Result, error) {
		t.Helper()
		route, ok := Match(path)
		if !ok {
			t.Fatal("unknown route", path)
		}
		r := httptest.NewRequest("POST", path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		return h.Execute(httptest.NewRecorder(), r, iam.Principal{}, route)
	}
	for _, invalid := range []struct{ path, body string }{
		{preview, `{"action":"archive","version":5,"values":{"code":"X"}}`},
		{preview, `{"action":"restore","version":5,"values":null}`},
		{preview, `{"action":"restore","version":5,"values":{}}`},
		{restore, `{"version":5,"values":{}}`},
		{restore, `{"version":5,"values":{"code":"X"},"action":"restore"}`},
		{"/records/Order/" + id + "/archive", `{"version":5,"values":{"code":"X"}}`},
	} {
		if _, err := call(invalid.path, invalid.body); !errors.Is(err, records.ErrInvalid) {
			t.Fatalf("unexpected result for %s: %v", invalid.body, err)
		}
	}
	if store.preview.ID != "" || store.committed.ID != "" {
		t.Fatal("invalid command reached storage")
	}
	if result, err := call(preview, `{"action":"restore","version":5,"values":{"code":"X"}}`); err != nil ||
		result.Status != 200 || result.Body.(records.LifecyclePreview).Total != 1 || store.committed.ID != "" {
		t.Fatal("preview", result, err)
	}
	if result, err := call(restore, `{"version":5,"values":{"code":"X"}}`); err != nil ||
		result.Status != 200 || result.Body.(records.Row).Version != 6 {
		t.Fatal("restore", result, err)
	}
	for _, row := range []records.Row{store.preview, store.committed} {
		if row.ID != id || row.Version != 5 || len(row.Values) != 1 || row.Values["code"] != "X" {
			t.Fatal("incorrect restore inputs", row)
		}
	}
}

func TestInvalidIdempotencyKeyRejectsMutation(t *testing.T) {
	h := Handler{}
	route, _ := Match("/records/Invoice/drafts")
	for _, keys := range [][]string{{""}, {"first", "second"}, {strings.Repeat("x", 129)}, {"bad\tkey"}, {"не ASCII"}} {
		r := httptest.NewRequest("POST", "/records/Invoice/drafts", nil)
		for _, k := range keys {
			r.Header.Add("Idempotency-Key", k)
		}
		_, err := h.Execute(httptest.NewRecorder(), r, iam.Principal{}, route)
		if !errors.Is(err, records.ErrInvalid) {
			t.Fatalf("invalid key %q accepted: %v", keys, err)
		}
	}
}

func TestExpressionCompilerHasNoHTTPRoute(t *testing.T) {
	if _, ok := Match("/expressions/compile"); ok {
		t.Fatal("the shared record router exposed compilation")
	}
}

func TestRecordValidationFailureClassification(t *testing.T) {
	required := &records.FieldError{Field: "folder", Code: "required"}
	invalid := &records.FieldError{Field: "balance", Code: "invalid_when"}
	duplicate := &records.FieldError{Field: "email", Code: "unique"}
	for _, tc := range []struct {
		err  error
		code string
		n    int
	}{
		{required, "VALIDATION_FAILED", 1},
		{invalid, "VALIDATION_FAILED", 1},
		{errors.Join(duplicate, required, invalid), "VALIDATION_FAILED", 3},
		{duplicate, "INVALID_RECORD", 1},
		{records.ErrInvalid, "INVALID_RECORD", 0},
		{errors.Join(invalid, records.ErrForbidden), "INVALID_RECORD", 0},
	} {
		if got := Failure(tc.err); got.Status != 400 || got.Code != tc.code || len(got.Issues) != tc.n {
			t.Errorf("%v: %+v", tc.err, got)
		}
	}
}

func TestLogValidationKeepsReasonsPrivate(t *testing.T) {
	var buf bytes.Buffer
	logger := log.New(&buf, "", 0)
	err := errors.Join(&records.FieldError{Field: "note", Code: "invalid_value", DiagnosticCode: "invalid_when", ID: "record-id", Reason: "private cause", Params: map[string]any{"message": "private message"}}, &records.FieldError{Field: "price", Code: "required"})
	route := Route{Object: "Deal", operation: "validate"}
	logValidation(logger, "POST", route, "revision-1", err)
	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 2 || strings.Contains(buf.String(), "private") || strings.Contains(buf.String(), "record-id") || !strings.Contains(lines[0], "invalid_when") || !strings.Contains(lines[1], "required") || !strings.Contains(lines[0], "revision-1") || !strings.Contains(lines[0], "validate") {
		t.Fatal(buf.String())
	}
	buf.Reset()
	denied := &records.RuleAccessError{Object: "Deal", Field: "note"}
	if !errors.Is(denied, records.ErrForbidden) || records.ValidationIssues(denied) != nil || strings.Contains(denied.Error(), "note") {
		t.Fatal("rule address must stay private")
	}
	logValidation(logger, "PATCH", route, "revision-2", denied)
	if !strings.Contains(buf.String(), "inaccessible_input") {
		t.Fatal(buf.String())
	}
}
