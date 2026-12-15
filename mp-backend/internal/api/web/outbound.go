package web

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

const webhookPath = "/admin/webhooks"

func (rt *Router) webhookRoute(path string) (string, http.HandlerFunc, bool) {
	if path == webhookPath {
		return "GET, POST", rt.sessionAction(rt.browserWebhooks), true
	}
	id, ok := strings.CutPrefix(path, webhookPath+"/")
	if !ok || !records.ValidID(id) {
		return "", nil, false
	}
	return "DELETE", rt.sessionAction(rt.browserWebhooks), true
}

func (rt *Router) browserWebhooks(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	if rt.webhooks == nil {
		reject(w, 503, "webhooks_unavailable")
		return
	}
	if r.Method != "GET" && r.URL.RawQuery != "" || r.Method != "POST" && r.ContentLength != 0 || len(r.Header.Values("Idempotency-Key")) != 0 {
		reject(w, 400, "invalid_webhook")
		return
	}
	ctx := r.Context()
	switch r.Method {
	case http.MethodGet:
		query, err := jobQuery(r, "keyId")
		if err != nil {
			reject(w, 400, "invalid_webhook")
			return
		}
		items, err := rt.webhooks.List(ctx, p, query.Get("keyId"))
		if err != nil {
			webhookError(w, err)
			return
		}
		reply(w, 200, map[string]any{"items": items})
	case http.MethodPost:
		var raw json.RawMessage
		if !decodeBody(w, r, &raw, "invalid_webhook") {
			return
		}
		obj, err := jsonutil.ParseObject(raw)
		var input integrations.Subscribe
		if err != nil || len(obj) != 4 || obj["keyId"] == nil || obj["object"] == nil || obj["actions"] == nil || obj["endpoint"] == nil || json.Unmarshal(raw, &input) != nil {
			reject(w, 400, "invalid_webhook")
			return
		}
		grant, err := rt.webhooks.Subscribe(ctx, p, input)
		if err != nil {
			webhookError(w, err)
			return
		}
		reply(w, 201, grant)
	case http.MethodDelete:
		if err := rt.webhooks.Delete(ctx, p, strings.TrimPrefix(r.URL.Path, webhookPath+"/")); err != nil {
			webhookError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
}

func webhookError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, records.ErrInvalid):
		reject(w, 400, "invalid_webhook")
	case errors.Is(err, records.ErrForbidden):
		reject(w, 403, "webhook_forbidden")
	case errors.Is(err, records.ErrNotFound):
		reject(w, 404, "webhook_key_not_found")
	case errors.Is(err, records.ErrConflict):
		reject(w, 409, "webhook_conflict")
	case errors.Is(err, iam.ErrInvalidCredential):
		iamError(w, err)
	default:
		reject(w, 503, "webhooks_unavailable")
	}
}
