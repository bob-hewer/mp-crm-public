package web

import (
	"encoding/json"
	"errors"
	"net/http"

	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

type registrationProblem struct {
	Error string `json:"error"`
	Field string `json:"field,omitempty"`
}

func (rt *Router) previewInvitation(w http.ResponseWriter, r *http.Request) {
	if rt.registration == nil {
		reject(w, 503, "iam_unavailable")
		return
	}
	if r.URL.RawQuery != "" || len(r.Header.Values("Idempotency-Key")) != 0 {
		reject(w, 400, "invalid_invitation")
		return
	}
	in := profileBody(w, r, "invalid_invitation", "invitationKey")
	if in == nil {
		return
	}
	key, ok := in["invitationKey"].(string)
	if !ok {
		reject(w, 400, "invalid_invitation")
		return
	}
	target, err := rt.registration.PreviewInvitation(r.Context(), key)
	switch {
	case err == nil:
		reply(w, 200, target)
	case errors.Is(err, iam.ErrInvalidInvitation):
		reject(w, 403, "invalid_invitation")
	default:
		iamError(w, err)
	}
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
	var raw json.RawMessage
	if !decodeBody(w, r, &raw, "invalid_registration") {
		return
	}
	in, err := jsonutil.ParseObject(raw)
	if err != nil {
		reject(w, 400, "invalid_registration")
		return
	}
	for field := range in {
		switch field {
		case "name", "email", "login", "password", "invitationKey":
		default:
			reject(w, 400, "invalid_registration")
			return
		}
	}
	var key *string
	if value, present := in["invitationKey"]; present {
		invitation, ok := value.(string)
		if !ok {
			reject(w, 400, "invalid_registration")
			return
		}
		key = &invitation
	}
	// Even a null or empty profile field selects the new form. It must never
	// silently create a login-only account on an incomplete submission.
	_, named := in["name"]
	_, emailed := in["email"]
	fields := []string{"login", "password"}
	if named || emailed {
		fields = append(fields, "name", "email")
	}
	for _, field := range fields {
		if value, ok := in[field].(string); !ok || value == "" {
			reply(w, 400, registrationProblem{Error: "invalid_registration", Field: field})
			return
		}
	}
	login, password := in["login"].(string), in["password"].(string)
	if named || emailed {
		identity := iam.RegistrationIdentity{Login: login, Name: in["name"].(string), Email: in["email"].(string)}
		err = rt.registration.RegisterProfile(r.Context(), identity, password, key)
	} else {
		err = rt.registration.Register(r.Context(), login, password, key)
	}
	var invalid *iam.RegistrationError
	var field string
	if errors.As(err, &invalid) {
		field = invalid.Field
	}
	switch {
	case err == nil:
		w.WriteHeader(http.StatusCreated)
	case errors.Is(err, iam.ErrInvalidRegistration):
		reply(w, 400, registrationProblem{Error: "invalid_registration", Field: field})
	case errors.Is(err, iam.ErrRegistrationConflict):
		reply(w, 409, registrationProblem{Error: "registration_conflict", Field: field})
	case errors.Is(err, iam.ErrInvalidInvitation):
		reject(w, 403, "invalid_invitation")
	case errors.Is(err, iam.ErrInvitationRequired):
		reject(w, 403, "invitation_required")
	default:
		iamError(w, err)
	}
}
