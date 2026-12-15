package web

import (
	"errors"
	"net/http"

	"mpcrm/internal/iam"
)

type authResponse struct {
	State     string `json:"state"`
	SubjectID string `json:"subjectId,omitempty"`
	CSRFToken string `json:"csrfToken,omitempty"`
}

func (rt *Router) auth(w http.ResponseWriter, r *http.Request) {
	_, session, err := rt.lookupSession(r)
	if err == nil {
		reply(w, 200, authResponse{State: "authenticated", SubjectID: session.Principal.SubjectID, CSRFToken: session.CSRFToken})
		return
	}
	// Only offer setup or sign-in when the required services are configured.
	if !errors.Is(err, iam.ErrInvalidCredential) || rt.sessions == nil || rt.passwords == nil || rt.registration == nil {
		reject(w, 503, "iam_unavailable")
		return
	}
	open, err := rt.registration.Available(r.Context())
	if err != nil {
		reject(w, 503, "iam_unavailable")
		return
	}
	state := "login_required"
	if open {
		state = "setup_required"
	}
	reply(w, 200, authResponse{State: state})
}
