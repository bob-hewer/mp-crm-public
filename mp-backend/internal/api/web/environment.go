package web

import (
	"net/http"

	"mpcrm/internal/iam"
)

func (rt *Router) readEnvironment(w http.ResponseWriter, r *http.Request, p iam.Principal) {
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
	reply(w, 200, rt.environment)
}
