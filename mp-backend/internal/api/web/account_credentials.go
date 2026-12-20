package web

import (
	"context"
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type AdministratorService interface {
	AdministratorGrant(context.Context, iam.Principal, string) (iam.AdministratorGrant, error)
	SetAdministrator(context.Context, iam.Principal, string, iam.AdministratorGrant) error
}

type CredentialService interface {
	ChangePassword(context.Context, iam.Principal, netip.Addr, string, string) error
	RevokeSessions(context.Context, iam.Principal) error
	ResetPassword(context.Context, string, string) error
	IssuePasswordReset(context.Context, iam.Principal, string) (string, time.Time, error)
	SetAccountBlocked(context.Context, iam.Principal, string, bool) error
}

type passwordResetGrant struct {
	URL       string    `json:"url"`
	ExpiresAt time.Time `json:"expiresAt"`
}

func credentialError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, iam.ErrInvalidRegistration):
		reject(w, 400, "invalid_password")
	case errors.Is(err, access.ErrForbidden):
		reject(w, 403, "account_forbidden")
	case errors.Is(err, records.ErrNotFound):
		reject(w, 404, "account_not_found")
	default:
		iamError(w, err)
	}
}

func (rt *Router) credentialRoute(path string) (string, http.HandlerFunc, bool) {
	rest, ok := strings.CutPrefix(path, "/admin/iam/accounts/")
	id, action, found := strings.Cut(rest, "/")
	if !ok || !found || !records.ValidID(id) {
		return "", nil, false
	}
	if action == "administrator" {
		return "GET, PUT", rt.sessionAction(rt.administratorGrant(id)), true
	}
	if action != "block" && action != "password-reset" {
		return "", nil, false
	}
	return "POST", rt.sessionAction(func(w http.ResponseWriter, r *http.Request, p iam.Principal) {
		if !credentialRequest(w, r) {
			return
		}
		if action == "password-reset" && r.ContentLength != 0 {
			reject(w, 400, "invalid_credential_request")
			return
		}
		if rt.credentials == nil {
			reject(w, 503, "iam_unavailable")
			return
		}
		if action == "block" {
			var in struct {
				Blocked *bool `json:"blocked"`
			}
			if !decodeBody(w, r, &in, "invalid_block_request") {
				return
			}
			if in.Blocked == nil {
				reject(w, 400, "invalid_block_request")
				return
			}
			if err := rt.credentials.SetAccountBlocked(r.Context(), p, id, *in.Blocked); err != nil {
				credentialError(w, err)
				return
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		key, deadline, err := rt.credentials.IssuePasswordReset(r.Context(), p, id)
		if err != nil {
			credentialError(w, err)
			return
		}
		link := rt.origin + "/reset-password#resetKey=" + url.QueryEscape(key)
		reply(w, 201, passwordResetGrant{link, deadline})
	}), true
}

func credentialRequest(w http.ResponseWriter, r *http.Request) bool {
	if r.URL.RawQuery != "" || len(r.Header.Values("Idempotency-Key")) != 0 {
		reject(w, 400, "invalid_credential_request")
		return false
	}
	return true
}

// The one-use authorization travels in the body. Redemption never logs
// the browser in or consumes the caller's current session credential.
func (rt *Router) resetPassword(w http.ResponseWriter, r *http.Request) {
	if !credentialRequest(w, r) {
		return
	}
	var in struct {
		ResetKey    string `json:"resetKey"`
		NewPassword string `json:"newPassword"`
	}
	if !decodeBody(w, r, &in, "invalid_reset_request") {
		return
	}
	if in.ResetKey == "" || in.NewPassword == "" {
		reject(w, 400, "invalid_reset_request")
		return
	}
	if rt.credentials == nil {
		reject(w, 503, "iam_unavailable")
		return
	}
	if err := rt.credentials.ResetPassword(r.Context(), in.ResetKey, in.NewPassword); err != nil {
		credentialError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (rt *Router) ownCredentials(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	if !credentialRequest(w, r) {
		return
	}
	if r.URL.Path == "/iam/session/rotate" {
		rotator, ok := rt.sessions.(interface {
			Rotate(context.Context, string) (iam.Grant, error)
		})
		if !ok {
			reject(w, 503, "iam_unavailable")
			return
		}
		var in struct {
			RememberMe bool `json:"rememberMe"`
		}
		if r.ContentLength != 0 && !decodeBody(w, r, &in, "invalid_rotation_request") {
			return
		}
		g, err := rotator.Rotate(r.Context(), rt.credential(r, sessionCookie))
		if err != nil {
			credentialError(w, err)
			return
		}
		if rt.issueCookie(w, sessionCookie, g, in.RememberMe) {
			reply(w, 200, csrfResponse{g.CSRFToken})
		}
		return
	}
	if rt.credentials == nil {
		reject(w, 503, "iam_unavailable")
		return
	}
	var err error
	if r.URL.Path == "/iam/password/change" {
		var in struct {
			CurrentPassword string `json:"currentPassword"`
			NewPassword     string `json:"newPassword"`
		}
		if !decodeBody(w, r, &in, "invalid_password_request") {
			return
		}
		if in.CurrentPassword == "" || in.NewPassword == "" {
			reject(w, 400, "invalid_password_request")
			return
		}
		ip, e := rt.clientIP.Addr(r)
		if e != nil {
			iamError(w, e)
			return
		}
		err = rt.credentials.ChangePassword(r.Context(), p, ip, in.CurrentPassword, in.NewPassword)
	} else {
		if r.ContentLength != 0 {
			reject(w, 400, "invalid_credential_request")
			return
		}
		err = rt.credentials.RevokeSessions(r.Context(), p)
	}
	if err != nil {
		credentialError(w, err)
		return
	}
	rt.expire(w, sessionCookie)
	w.WriteHeader(http.StatusNoContent)
}

func (rt *Router) administratorGrant(id string) func(http.ResponseWriter, *http.Request, iam.Principal) {
	return func(w http.ResponseWriter, r *http.Request, p iam.Principal) {
		if !credentialRequest(w, r) {
			return
		}
		if rt.administrators == nil {
			reject(w, 503, "iam_unavailable")
			return
		}
		if r.Method == http.MethodGet {
			grant, err := rt.administrators.AdministratorGrant(r.Context(), p, id)
			if err != nil {
				credentialError(w, err)
				return
			}
			reply(w, 200, grant)
			return
		}
		var in struct {
			Administrator *bool `json:"administrator"`
			ACLRevision   int64 `json:"aclRevision"`
		}
		if !decodeBody(w, r, &in, "invalid_administrator_request") {
			return
		}
		if in.Administrator == nil || in.ACLRevision < 1 {
			reject(w, 400, "invalid_administrator_request")
			return
		}
		change := iam.AdministratorGrant{Administrator: *in.Administrator, ACLRevision: in.ACLRevision}
		err := rt.administrators.SetAdministrator(r.Context(), p, id, change)
		switch {
		case errors.Is(err, records.ErrConflict):
			reject(w, 409, "acl_conflict")
		case errors.Is(err, iam.ErrLastAdministrator):
			reject(w, 409, "last_administrator")
		case err != nil:
			credentialError(w, err)
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	}
}
