package web

import (
	"encoding/json"
	"net/http"

	"mpcrm/internal/core/document"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

// This is an editor transformation only. It does not resolve records,
// dereference links, store originals or grant access to any field.
func convertDocument(w http.ResponseWriter, r *http.Request, _ iam.Principal) {
	const invalid = "invalid_document"
	if r.URL.RawQuery != "" || len(r.Header.Values("Idempotency-Key")) != 0 {
		reject(w, 400, invalid)
		return
	}
	var raw json.RawMessage
	if !decodeLimitedBody(w, r, &raw, invalid, document.MaxBytes+1024) {
		return
	}
	obj, err := jsonutil.ParseObject(raw)
	if err != nil || len(obj) != 1 {
		reject(w, 400, invalid)
		return
	}
	var result document.Conversion
	if markdown, ok := obj["markdown"].(string); ok {
		result, err = document.FromMarkdown(markdown)
	} else {
		result, err = document.FromDocument(obj["document"])
	}
	if err != nil {
		reject(w, 400, invalid)
		return
	}
	reply(w, 200, result)
}
