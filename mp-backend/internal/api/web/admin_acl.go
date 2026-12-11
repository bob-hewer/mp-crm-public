package web

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/jsonutil"
)

// The repository checks the administrator, catalog and policy in one transaction.
type RecordACL interface {
	ObjectACL(context.Context, iam.Principal, string) (records.ObjectACL, error)
	ReplaceObjectACL(context.Context, iam.Principal, string, records.ObjectACL) error
}

const aclPrefix = "/admin/acl/"

func (rt *Router) adminACL(w http.ResponseWriter, r *http.Request) {
	_, session, err := rt.lookupSession(r)
	if err != nil {
		iamError(w, err)
		return
	}
	if r.Method == http.MethodPut && !csrfOK(r, session.CSRFToken) {
		reject(w, 403, "invalid_csrf")
		return
	}
	if rt.acl == nil {
		reject(w, 503, "acl_unavailable")
		return
	}
	object := strings.TrimPrefix(r.URL.Path, aclPrefix)
	if !metadata.ValidObjectKey(object) {
		reject(w, 404, "not_found")
		return
	}
	if r.Method == http.MethodGet {
		policy, err := rt.acl.ObjectACL(r.Context(), session.Principal, object)
		if err != nil {
			aclError(w, err)
			return
		}
		reply(w, 200, policy)
		return
	}
	var body aclRequest
	if !decodeLimitedBody(w, r, &body, "invalid_acl", 1<<20) {
		return
	}
	if err := rt.acl.ReplaceObjectACL(r.Context(), session.Principal, object, records.ObjectACL(body)); err != nil {
		aclError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type aclRequest records.ObjectACL

// Exact JSON names and array types matter: a misspelled or null "fields"
// must never be treated as a request to grant every field.
func (p *aclRequest) UnmarshalJSON(raw []byte) error {
	o, err := jsonutil.ParseObject(raw)
	if err != nil {
		return records.ErrInvalid
	}
	for k, v := range o {
		switch k {
		case "ownerField", "groupField":
			if field, ok := v.(string); !ok || field == "" {
				return records.ErrInvalid
			}
		case "availableScopes":
			items, ok := v.([]any)
			if !ok {
				return records.ErrInvalid
			}
			for _, item := range items {
				switch item {
				case "all", "own", "group":
				default:
					return records.ErrInvalid
				}
			}
		case "grants":
		default:
			return records.ErrInvalid
		}
	}
	items, ok := o["grants"].([]any)
	if !ok {
		return records.ErrInvalid
	}
	for _, item := range items {
		g, ok := item.(map[string]any)
		if !ok {
			return records.ErrInvalid
		}
		for _, key := range []string{"roleId", "action", "scope"} {
			if _, ok := g[key].(string); !ok {
				return records.ErrInvalid
			}
		}
		for k, v := range g {
			switch k {
			case "roleId", "action", "scope":
			case "fieldAccess", "attributeAccess":
				exceptions, ok := v.(map[string]any)
				if !ok {
					return records.ErrInvalid
				}
				for _, grant := range exceptions {
					if _, ok := grant.(bool); !ok {
						return records.ErrInvalid
					}
				}
			case "fields":
				fs, ok := v.([]any)
				if !ok {
					return records.ErrInvalid
				}
				for _, field := range fs {
					if _, ok := field.(string); !ok {
						return records.ErrInvalid
					}
				}
			default:
				return records.ErrInvalid
			}
		}
	}
	return json.Unmarshal(raw, (*records.ObjectACL)(p))
}

func aclError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, records.ErrForbidden):
		reject(w, 403, "acl_forbidden")
	case errors.Is(err, records.ErrNotFound):
		reject(w, 404, "not_found")
	case errors.Is(err, records.ErrInvalid):
		reject(w, 400, "invalid_acl")
	case errors.Is(err, records.ErrConflict):
		reject(w, 409, "acl_conflict")
	default:
		reject(w, 503, "acl_unavailable")
	}
}
