package web

import (
	"encoding/json"
	"errors"
	"net/http"

	"mpcrm/internal/iam"
)

type registerRequest struct {
	Login    string `json:"login"`
	Password string `json:"password"`
	// Distinguish an omitted credential from an explicitly invalid one.
	InvitationKey json.RawMessage `json:"invitationKey"`
}

func (rt *Router) register(w http.ResponseWriter, r *http.Request) {
	if rt.registration == nil {
		reject(w, 503, "iam_unavailable")
		return
	}
	if r.Method == http.MethodGet {
		open, err := rt.registration.Available(r.Context())
		if err != nil {
			iamError(w, err)
			return
		}
		reply(w, 200, struct {
			FirstAdminAvailable bool `json:"firstAdminAvailable"`
		}{open})
		return
	}
	// This anonymous operation never reads a session cookie or creates a session.
	// The router checks Origin/Referer, and the body must use JSON.
	var in registerRequest
	if !decodeBody(w, r, &in, "invalid_registration") {
		return
	}
	if in.Login == "" || in.Password == "" {
		reject(w, 400, "invalid_registration")
		return
	}
	var key *string
	if in.InvitationKey != nil {
		if err := json.Unmarshal(in.InvitationKey, &key); err != nil || key == nil {
			reject(w, 400, "invalid_registration")
			return
		}
	}
	err := rt.registration.Register(r.Context(), in.Login, in.Password, key)
	switch {
	case err == nil:
		w.WriteHeader(http.StatusCreated)
	case errors.Is(err, iam.ErrInvalidRegistration):
		reject(w, 400, "invalid_registration")
	case errors.Is(err, iam.ErrInvalidInvitation):
		reject(w, 403, "invalid_invitation")
	case errors.Is(err, iam.ErrInvitationRequired):
		reject(w, 403, "invitation_required")
	default:
		iamError(w, err)
	}
}
