package web

import (
	"errors"
	"net/http"
	"strings"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func (rt *Router) serveRecord(w http.ResponseWriter, r *http.Request, route recordhttp.Route) {
	_, session, err := rt.lookupSession(r)
	if err != nil {
		iamError(w, err)
		return
	}
	if r.Method != "GET" && !csrfOK(r, session.CSRFToken) {
		reject(w, 403, "invalid_csrf")
		return
	}
	result, err := rt.records.Execute(w, r, session.Principal, route)
	if err != nil {
		if errors.Is(err, iam.ErrInvalidCredential) {
			iamError(w, err)
			return
		}
		problem := recordhttp.Failure(err)
		reply(w, problem.Status, struct {
			Action  string               `json:"action"`
			Error   string               `json:"error"`
			Message string               `json:"message"`
			Issues  []records.FieldError `json:"issues,omitempty"`
		}{route.Action(r.Method), strings.ToLower(problem.Code), problem.Message, problem.Issues})
		return
	}
	if result.WriteStream(w, r) {
		return
	}
	if result.Status == 204 {
		w.WriteHeader(204)
		return
	}
	reply(w, result.Status, result.Body)
}
