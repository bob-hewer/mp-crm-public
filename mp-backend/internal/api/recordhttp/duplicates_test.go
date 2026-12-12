package recordhttp

import (
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestStrictMatchingCommands(t *testing.T) {
	h := Handler{}
	const base = "/records/Deal/"
	const target = `{"id":"38b09657-e435-486d-be8f-cc4ce09e875d","version":1}`
	const source = `{"id":"ef53dd00-4b19-415c-99b7-b9734f3b35ec","version":2}`
	const pair = `"target":` + target + `,"source":` + source
	call := func(suffix, body, key string) error {
		t.Helper()
		r := httptest.NewRequest("POST", base+suffix, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		if key != "" {
			r.Header.Set("Idempotency-Key", key)
		}
		route, ok := Match(r.URL.Path)
		if !ok || route.Methods != "POST" || route.IntegrationOnly() != (route.operation == "upsert") {
			t.Fatal(suffix, route)
		}
		_, err := h.Execute(httptest.NewRecorder(), r, iam.Principal{KeyID: records.NewID()}, route)
		return err
	}
	// No repository is attached. Invalid requests must fail before dispatch.
	for _, tc := range []struct{ path, body, key string }{
		{"duplicates", `{"values":{}}`, ""},
		{"duplicates", `{"values":{"name":"x"},"excludeId":null}`, ""},
		{"duplicates", `{"values":{"name":"x"},"excludeId":"bad"}`, ""},
		{"duplicates", `{"values":{"name":"x"},"version":1}`, ""},
		{"duplicates", `{"values":{"name":"x"}}`, "ignored"},
		{"duplicates?limit=1", `{"values":{"name":"x"}}`, ""},
		{"upsert", `{}`, ""},
		{"upsert", `{"values":{}}`, ""},
		{"upsert", `{"values":{"name":"x"},"values":{}}`, ""},
		{"upsert", `{"values":{"name":"x"},"version":1}`, ""},
		{"upsert", `{"values":{"name":"x"},"related":[]}`, ""},
		{"upsert", `{"values":{"name":"x"}}`, strings.Repeat("x", 129)},
		{"merge", `{` + pair + `}`, ""},
		{"merge", `{` + pair + `,"confirm":"true"}`, ""},
		{"merge", `{` + pair + `,"confirm":true,"values":null}`, ""},
		{"merge", `{` + pair + `,"confirm":true,"unknown":null}`, ""},
		{"merge", `{"source":` + source + `,"target":` + source + `,"confirm":true}`, ""},
		{"merge", `{` + strings.Replace(pair, "version\":2", "version\":0", 1) + `,"confirm":true}`, ""},
		{"merge", `{` + strings.Replace(pair, "version\":1", "version\":1,\"extra\":1", 1) + `,"confirm":false}`, ""},
		{"merge", `{` + pair + `,"confirm":true}`, "ignored"},
	} {
		if err := call(tc.path, tc.body, tc.key); !errors.Is(err, records.ErrInvalid) {
			t.Error(tc, err)
		}
	}
}
