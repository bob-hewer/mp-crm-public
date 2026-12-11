package recordhttp

import (
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
)

func TestRecordRoutesAndStrictCommands(t *testing.T) {
	for path, want := range map[string]string{"/records/Invoice": "GET, POST", "/records/Invoice/drafts": "POST", "/records/Invoice/7fe7314b-e496-45d2-8b2f-b60e445db0d1": "GET, PATCH, DELETE", "/records/Invoice/7fe7314b-e496-45d2-8b2f-b60e445db0d1/relations/tags": "GET, PUT, DELETE", "/records/Invoice/admin": "", "/records/Invoice/drafts/": ""} {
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
