package web

import (
	"errors"
	"net/http"

	"mpcrm/internal/core/messages"
	"mpcrm/internal/iam"
)

type entryMessages struct {
	MessageOverrides map[string]map[string]string `json:"messageOverrides,omitempty"`
}

func (rt *Router) publicMessages() entryMessages {
	if provider, ok := rt.metadataProvider.(metadataPreviewer); ok {
		if catalog := provider.Snapshot(); catalog != nil {
			return entryMessages{MessageOverrides: messages.EntryOverrides(catalog.MessageOverrides())}
		}
	}
	return entryMessages{}
}

// Password and invitation links never probe an existing session.
func (rt *Router) entryMessages(w http.ResponseWriter, _ *http.Request) {
	reply(w, http.StatusOK, rt.publicMessages())
}

type authResponse struct {
	entryMessages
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
	reply(w, 200, authResponse{State: state, entryMessages: rt.publicMessages()})
}
