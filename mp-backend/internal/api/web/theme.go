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
func themeChange(w http.ResponseWriter, r *http.Request, versionKey string, dst any) bool {
	var raw json.RawMessage
	if !decodeLimitedBody(w, r, &raw, "invalid_theme", 1<<20) {
		return false
	}
	obj, err := jsonutil.ParseObject(raw)
	if err != nil || len(obj) != 3 || obj["revision"] == nil || obj["values"] == nil || obj[versionKey] == nil || json.Unmarshal(raw, dst) != nil {
		reject(w, 400, "invalid_theme")
		return false
	}
	return true
}

func (rt *Router) theme(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	if rt.preferences == nil {
		reject(w, 503, "theme_unavailable")
		return
	}
	if r.URL.RawQuery != "" || len(r.Header.Values("Idempotency-Key")) != 0 || r.Method == "GET" && r.ContentLength != 0 {
		reject(w, 400, "invalid_theme")
		return
	}
	var snapshot preferences.Snapshot
	var err error
	switch r.URL.Path {
	case "/theme":
		snapshot, err = rt.preferences.ReadPreferences(r.Context(), p, preferences.Theme)
	case "/admin/theme":
		var change preferences.Defaults
		if !themeChange(w, r, "formatVersion", &change) {
			return
		}
		snapshot, err = rt.preferences.SaveDefaults(r.Context(), p, preferences.Theme, change)
	case "/theme/preferences":
		var change struct {
			ThemeRevision int64 `json:"themeRevision"`
			preferences.Personal
		}
		if !themeChange(w, r, "themeRevision", &change) {
			return
		}
		snapshot, err = rt.preferences.SavePersonal(r.Context(), p, preferences.Theme, change.ThemeRevision, change.Personal)
	}
	switch {
	case err == nil:
		reply(w, 200, struct {
			Theme     preferences.Defaults `json:"theme"`
			Personal  preferences.Personal `json:"personal"`
			CanManage bool                 `json:"canManage"`
		}{snapshot.Defaults, snapshot.Personal, snapshot.CanManage})
	case errors.Is(err, preferences.ErrInvalid):
		reject(w, 400, "invalid_theme")
	case errors.Is(err, preferences.ErrConflict):
		reject(w, 409, "theme_conflict")
	case errors.Is(err, access.ErrForbidden):
		reject(w, 403, "theme_forbidden")
	case errors.Is(err, iam.ErrInvalidCredential):
		iamError(w, err)
	default:
		reject(w, 503, "theme_unavailable")
	}
}
