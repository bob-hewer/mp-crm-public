package web

import (
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/internal/core/document"
)

func TestBrowserDocumentConversion(t *testing.T) {
	h := NewRouter(origin, Providers{Sessions: new(testIAM)})
	cookie := h.cookie(sessionCookie, "").Name + "=signed-in"
	const path = "/documents/convert"
	headers := []string{"Content-Type", "application/json", "Origin", origin, "Cookie", cookie, "X-CSRF-Token", "session-csrf"}
	const raw = `{"markdown":"Hello **team**"}`
	for _, tc := range []struct{ n, status int }{{4, 401}, {6, 403}, {8, 200}} {
		w := call(h, "POST", path, raw, headers[:tc.n]...)
		if w.Code != tc.status {
			t.Error(w.Code, tc.status, w.Body.String())
		}
	}
	w := call(h, "POST", path, raw, headers...)
	var out document.Conversion
	if json.Unmarshal(w.Body.Bytes(), &out) != nil || out.Text != "Hello team" || out.Preview != out.Text || out.Markdown != "Hello **team**" || len(out.Issues) > 0 || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(w.Body.String())
	}
	payload, _ := json.Marshal(map[string]any{"document": out.Document})
	if w := call(h, "POST", path, string(payload), headers...); w.Code != 200 {
		t.Error(w.Body.String())
	}
	for _, bad := range []string{`{"Markdown":"x"}`, `{"markdown":"a","markdown":"b"}`, `{"document":null}`, `{"markdown":[]}`, `{"document":{"type":"doc"}}`, `{"markdown":"a","document":{}}`, `{"markdown":"` + strings.Repeat("x", document.MaxMarkdownBytes+1) + `"}`} {
		if w := call(h, "POST", path, bad, headers...); w.Code != 400 {
			t.Error(w.Code, w.Body.String())
		}
	}
	if w := call(h, "POST", path, `{"markdown":"`+strings.Repeat("a", document.MaxBytes+1024)+`"}`, headers...); w.Code != 413 {
		t.Error(w.Code)
	}
}
