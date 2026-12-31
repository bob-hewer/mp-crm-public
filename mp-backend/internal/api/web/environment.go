package web

import (
	"errors"
	"log"
	"net/http"
	"strconv"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/clientip"
	"mpcrm/internal/config"
	"mpcrm/internal/core/diagnostics"
	"mpcrm/internal/core/messages"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

// EnvironmentAdmin identifies the requesting browser for a read-only login
// check on the proposed database. Never persist it with installation settings.
type EnvironmentAdmin struct {
	Principal      iam.Principal
	SessionDigest  string
	Source         clientip.Source
	ReplacingProxy bool
}

// The router can publish and edit the projection, but cannot read credentials.
type EnvironmentSettings interface {
	Environment() (string, []config.Variable)
	LastRestart() config.Restart
	Save(string, []config.Change, EnvironmentAdmin) (string, []config.Variable, error)
}

type environmentRequest struct {
	revision string
	changes  []config.Change
}

// Require a unique target and exactly one operation, including for secrets.
func (in *environmentRequest) UnmarshalJSON(raw []byte) error {
	body, err := jsonutil.ParseObject(raw)
	revision, _ := body["revision"].(string)
	changes, _ := body["changes"].([]any)
	if err != nil || len(body) != 2 || revision == "" || len(changes) == 0 {
		return config.ErrInvalidChange
	}
	in.revision = revision
	for _, item := range changes {
		change, _ := item.(map[string]any)
		name, _ := change["name"].(string)
		if len(change) != 2 || name == "" {
			return config.ErrInvalidChange
		}
		if value, ok := change["value"].(string); ok {
			in.changes = append(in.changes, config.Change{Name: name, Value: &value})
		} else if change["reset"] == true {
			in.changes = append(in.changes, config.Change{Name: name, Reset: true})
		} else {
			return config.ErrInvalidChange
		}
	}
	return nil
}

func (rt *Router) installationVariables(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	if rt.isAdministrator == nil {
		reject(w, 503, "environment_unavailable")
		return
	}
	allowed, err := rt.isAdministrator(r.Context(), p)
	if err != nil {
		reject(w, 503, "environment_unavailable")
		return
	}
	if !allowed {
		reject(w, 403, "forbidden")
		return
	}
	if rt.environment == nil {
		reject(w, 503, "environment_unavailable")
		return
	}
	if r.URL.RawQuery != "" {
		reject(w, 400, "invalid_environment")
		return
	}
	var revision string
	var rows []config.Variable
	if r.Method == http.MethodGet {
		revision, rows = rt.environment.Environment()
		if restart := rt.environment.LastRestart(); restart.Revision != "" {
			w.Header().Set("X-Settings-Restart", restart.Revision)
			if restart.LoginOrigin != "" {
				w.Header().Set("X-Settings-Login-Origin", restart.LoginOrigin)
			}
			if restart.Failure != "" {
				w.Header().Set("X-Settings-Failure", restart.Failure)
			}
		}
	} else {
		var body environmentRequest
		if !decodeLimitedBody(w, r, &body, "invalid_environment", 32<<10) {
			return
		}
		admin := EnvironmentAdmin{
			Principal: p, SessionDigest: iam.SessionDigest(rt.credential(r, sessionCookie)), Source: clientip.RequestSource(r),
		}
		for _, change := range body.changes {
			if change.Name == "HTTP_TRUSTED_PROXY" && change.Value != nil && *change.Value != "" {
				admin.ReplacingProxy = true
			}
		}
		revision, rows, err = rt.environment.Save(body.revision, body.changes, admin)
		if err != nil {
			var invalid *config.InvalidSetting
			switch {
			case errors.Is(err, config.ErrSettingsConflict):
				reject(w, 409, "environment_conflict")
			case errors.Is(err, config.ErrInvalidChange):
				reject(w, 400, "invalid_environment")
			case errors.As(err, &invalid):
				event := diagnostics.Event{EventID: records.NewID(), Action: "environment", Code: "invalid_environment"}
				var issues []records.FieldError
				for _, setting := range diagnostics.Collect[*config.InvalidSetting](err) {
					issues = append(issues, records.FieldError{Field: setting.Name, Code: setting.Code})
					event.Reasons = append(event.Reasons, diagnostics.Reason{
						Target: messages.TargetRef{Scope: "environment", Path: []string{setting.Name}},
						Code:   setting.Code, Label: setting.Name, Message: messages.MessageRef{Key: "environment." + setting.Code},
					})
				}
				recordhttp.LogDiagnostic(log.Default(), "environment validation: request=%s issues=%d", event.EventID, len(issues))
				w.Header().Set(recordhttp.EventHeader, event.EventID)
				reply(w, 400, map[string]any{"error": event.Code, "issues": issues, "diagnostic": event})
			default:
				reject(w, 503, "environment_unavailable")
			}
			return
		}
	}
	if rows == nil {
		result := map[string]string{"revision": revision}
		if restart := rt.environment.LastRestart(); restart.Revision == revision && restart.LoginOrigin != "" {
			result["loginOrigin"] = restart.LoginOrigin
		}
		reply(w, http.StatusAccepted, result)
		return
	}
	// A compressing proxy can rewrite a strong ETag. The browser needs the
	// exact revision for the subsequent compare-and-save.
	w.Header().Set("Cache-Control", "no-store, no-transform")
	w.Header().Set("ETag", strconv.Quote(revision))
	reply(w, 200, rows)
}
