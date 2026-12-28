package web

import (
	"errors"
	"net/http"
	"strings"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/diagnostics"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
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
		// The attempted graph has already rolled back. Fetch an independent
		// authorized projection for comparison. A simultaneous permission
		// change or deletion can leave the conflict without a current card.
		var current *records.Row
		if errors.Is(err, records.ErrVersionConflict) && r.Method == "PATCH" && route.Action(r.Method) == "update" && route.ID != "" {
			row, readErr := rt.records.Repository.GetWithImages(r.Context(), session.Principal, route.Object, route.ID, records.ImageOptions{})
			if readErr == nil {
				current = &row
			}
		}
		reply(w, problem.Status, struct {
			Diagnostic *diagnostics.Event   `json:"diagnostic,omitempty"`
			Workflow   *workflows.Issue     `json:"issue,omitempty"`
			Current    *records.Row         `json:"current,omitempty"`
			Action     string               `json:"action"`
			Error      string               `json:"error"`
			Message    string               `json:"message"`
			Issues     []records.FieldError `json:"issues,omitempty"`
		}{problem.Diagnostic(w.Header().Get(recordhttp.EventHeader), route.Action(r.Method)), problem.Workflow, current, route.Action(r.Method), strings.ToLower(problem.Code), problem.Message, problem.Issues})
		return
	}
	if result.WriteStream(w, r) {
		return
	}
	if result.Status == http.StatusNotModified {
		w.WriteHeader(result.Status)
		return
	}
	if result.Status == 204 {
		w.WriteHeader(204)
		return
	}
	reply(w, result.Status, result.Body)
}
