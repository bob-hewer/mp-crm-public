package recordhttp

import (
	"context"
	"errors"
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

func (s relationStore) GetWithImages(context.Context, iam.Principal, string, string, records.ImageOptions) (records.Row, error) {
	return s.row, nil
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
		if _, err := readChange(httptest.NewRecorder(), req, true); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %s: %v", body, err)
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
