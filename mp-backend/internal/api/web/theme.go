package web

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

type PreferenceStore interface {
	ReadPreferences(context.Context, iam.Principal, preferences.Section) (preferences.Snapshot, error)
	SaveDefaults(context.Context, iam.Principal, preferences.Section, preferences.Defaults) (preferences.Snapshot, error)
	SavePersonal(context.Context, iam.Principal, preferences.Section, int64, preferences.Personal) (preferences.Snapshot, error)
}

// Require all three properties, including revision zero. Extra fields must
// never let a caller select the owner or the settings section.
func preferenceChange(w http.ResponseWriter, r *http.Request, invalid, versionKey string, dst any) bool {
	var raw json.RawMessage
	if !decodeLimitedBody(w, r, &raw, invalid, 1<<20) {
		return false
	}
	obj, err := jsonutil.ParseObject(raw)
	if err != nil || len(obj) != 3 || obj["revision"] == nil || obj["values"] == nil || obj[versionKey] == nil || json.Unmarshal(raw, dst) != nil {
		reject(w, 400, invalid)
		return false
	}
	return true
}

func (rt *Router) browserPreferences(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	section := preferences.Theme
	switch r.URL.Path {
	case "/workspace", "/workspace/preferences", "/admin/workspace":
		section = preferences.Workspace
	}
	name := string(section)
	invalid := "invalid_" + name
	if rt.preferences == nil {
		reject(w, 503, name+"_unavailable")
		return
	}
	if r.URL.RawQuery != "" || len(r.Header.Values("Idempotency-Key")) != 0 || r.Method == "GET" && r.ContentLength != 0 {
		reject(w, 400, invalid)
		return
	}
	var snapshot preferences.Snapshot
	var err error
	switch r.URL.Path {
	case "/theme", "/workspace":
		snapshot, err = rt.preferences.ReadPreferences(r.Context(), p, section)
	case "/admin/theme", "/admin/workspace":
		var change preferences.Defaults
		if !preferenceChange(w, r, invalid, "formatVersion", &change) {
			return
		}
		snapshot, err = rt.preferences.SaveDefaults(r.Context(), p, section, change)
	case "/theme/preferences", "/workspace/preferences":
		var change struct {
			ThemeRevision     int64 `json:"themeRevision"`
			WorkspaceRevision int64 `json:"workspaceRevision"`
			preferences.Personal
		}
		if !preferenceChange(w, r, invalid, name+"Revision", &change) {
			return
		}
		revision := change.ThemeRevision
		if section == preferences.Workspace {
			revision = change.WorkspaceRevision
		}
		snapshot, err = rt.preferences.SavePersonal(r.Context(), p, section, revision, change.Personal)
	}
	switch {
	case err == nil:
		body := map[string]any{
			name: snapshot.Defaults, "personal": snapshot.Personal, "canManage": snapshot.CanManage,
		}
		if section == preferences.Theme {
			if provider, ok := rt.metadataProvider.(metadataPreviewer); ok {
				if catalog := provider.Snapshot(); catalog != nil {
					if overrides := catalog.MessageOverrides(); len(overrides) != 0 {
						body["messageOverrides"] = overrides
					}
				}
			}
		}
		if section == preferences.Workspace && snapshot.ACLRevision > 0 {
			body["aclRevision"] = snapshot.ACLRevision
		}
		if section == preferences.Workspace && !snapshot.CanManage && snapshot.AdminActions != nil {
			body["adminActions"] = snapshot.AdminActions
		}
		reply(w, 200, body)
	case errors.Is(err, preferences.ErrInvalid):
		reject(w, 400, invalid)
	case errors.Is(err, preferences.ErrConflict):
		reject(w, 409, name+"_conflict")
	case errors.Is(err, access.ErrForbidden):
		reject(w, 403, name+"_forbidden")
	case errors.Is(err, iam.ErrInvalidCredential):
		iamError(w, err)
	default:
		reject(w, 503, name+"_unavailable")
	}
}
