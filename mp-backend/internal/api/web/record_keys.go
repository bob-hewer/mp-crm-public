package web

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

// The implementation verifies the issuer's current administrative grant in the
// same transaction as issue, rotation or revocation. A browser session alone cannot issue a key.
type RecordKeys interface {
	ListRecordKeys(context.Context, iam.Principal, string, int, int) (iam.RecordKeyPage, error)
	IssueRecordKey(context.Context, iam.Principal, string, []string) (iam.RecordKeyGrant, error)
	RotateRecordKey(context.Context, iam.Principal, string) (iam.RecordKeyGrant, error)
	RevokeRecordKey(context.Context, iam.Principal, string) error
}

const recordKeyPath = "/admin/api-keys"

func (rt *Router) recordKeyRoute(path string) (string, http.HandlerFunc, bool) {
	if path == recordKeyPath {
		return "GET, POST", rt.recordKey, true
	}
	id, ok := strings.CutPrefix(path, recordKeyPath+"/")
	if key, rotate := strings.CutSuffix(id, "/rotate"); ok && rotate && key != "" && !strings.Contains(key, "/") {
		return "POST", rt.recordKey, true
	}
	if ok && id != "" && !strings.Contains(id, "/") {
		return "DELETE", rt.recordKey, true
	}
	return "", nil, false
}

type issueKeyRequest struct {
	Name   string
	Scopes []string
}

func (body *issueKeyRequest) UnmarshalJSON(raw []byte) error {
	object, err := jsonutil.ParseObject(raw)
	if err != nil || len(object) != 2 {
		return iam.ErrInvalidKeyRequest
	}
	name, ok := object["name"].(string)
	if !ok {
		return iam.ErrInvalidKeyRequest
	}
	items, ok := object["scopes"].([]any)
	if !ok {
		return iam.ErrInvalidKeyRequest
	}
	scopes := make([]string, len(items))
	for i, value := range items {
		scope, ok := value.(string)
		if !ok {
			return iam.ErrInvalidKeyRequest
		}
		scopes[i] = scope
	}
	body.Name, body.Scopes, err = iam.NormalizeKeySettings(name, scopes)
	return err
}

func (rt *Router) recordKey(w http.ResponseWriter, r *http.Request) {
	_, session, err := rt.lookupSession(r)
	if err != nil {
		iamError(w, err)
		return
	}
	if r.Method != http.MethodGet && !csrfOK(r, session.CSRFToken) {
		reject(w, 403, "invalid_csrf")
		return
	}
	if rt.recordKeys == nil {
		reject(w, 503, "api_keys_unavailable")
		return
	}
	if r.Method == http.MethodGet {
		query, err := jobQuery(r, "limit", "offset", "search")
		limit, offset, paginationErr := jobPagination(query)
		search := query.Get("search")
		if err != nil || paginationErr != nil || r.ContentLength != 0 || len(r.Header.Values("Idempotency-Key")) != 0 ||
			!utf8.ValidString(search) || utf8.RuneCountInString(search) > 160 || strings.IndexFunc(search, unicode.IsControl) >= 0 {
			reject(w, 400, "invalid_key_request")
			return
		}
		page, err := rt.recordKeys.ListRecordKeys(r.Context(), session.Principal, strings.TrimSpace(search), limit, offset)
		if err != nil {
			recordKeyError(w, err)
			return
		}
		reply(w, http.StatusOK, page)
		return
	}
	id := strings.TrimPrefix(r.URL.Path, recordKeyPath+"/")
	if key, rotate := strings.CutSuffix(id, "/rotate"); rotate {
		if r.ContentLength != 0 || r.URL.RawQuery != "" || len(r.Header.Values("Idempotency-Key")) != 0 {
			reject(w, 400, "invalid_key_request")
			return
		}
		grant, err := rt.recordKeys.RotateRecordKey(r.Context(), session.Principal, key)
		if err != nil {
			recordKeyError(w, err)
			return
		}
		reply(w, http.StatusOK, grant)
		return
	}
	if r.Method == http.MethodPost {
		var body issueKeyRequest
		if !decodeBody(w, r, &body, "invalid_key_request") {
			return
		}
		grant, err := rt.recordKeys.IssueRecordKey(r.Context(), session.Principal, body.Name, body.Scopes)
		if err != nil {
			recordKeyError(w, err)
			return
		}
		reply(w, http.StatusCreated, grant)
		return
	}
	if err := rt.recordKeys.RevokeRecordKey(r.Context(), session.Principal, id); err != nil {
		recordKeyError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
func recordKeyError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, iam.ErrInvalidKeyRequest):
		reject(w, 400, "invalid_key_request")
	case errors.Is(err, iam.ErrKeyForbidden):
		reject(w, 403, "api_key_forbidden")
	case errors.Is(err, iam.ErrKeyNotFound):
		reject(w, 404, "api_key_not_found")
	default:
		iamError(w, err)
	}
}
