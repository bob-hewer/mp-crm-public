package web

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"time"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

type ProfileStore interface {
	Profile(context.Context, iam.Principal) (iam.Profile, error)
	UpdateProfile(context.Context, iam.Principal, iam.ProfileChange) (iam.Profile, error)
}

type InvitationIssuer interface {
	IssueInvitation(context.Context, iam.Principal, string, time.Time) (string, error)
}

// Require exact property names even for case variants accepted by the
// standard struct decoder. Neither operation takes a subject or permissions.
func profileBody(w http.ResponseWriter, r *http.Request, code string, keys ...string) map[string]any {
	var raw json.RawMessage
	if !decodeBody(w, r, &raw, code) {
		return nil
	}
	fields, err := jsonutil.ParseObject(raw)
	if err != nil || len(fields) != len(keys) {
		reject(w, 400, code)
		return nil
	}
	for _, key := range keys {
		if fields[key] == nil {
			reject(w, 400, code)
			return nil
		}
	}
	return fields
}

func (rt *Router) browserProfile(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	if rt.profiles == nil {
		reject(w, 503, "iam_unavailable")
		return
	}
	if r.URL.RawQuery != "" || len(r.Header.Values("Idempotency-Key")) != 0 || r.Method == "GET" && r.ContentLength != 0 {
		reject(w, 400, "invalid_profile")
		return
	}
	var view iam.Profile
	var err error
	if r.Method == "GET" {
		view, err = rt.profiles.Profile(r.Context(), p)
	} else {
		in := profileBody(w, r, "invalid_profile", "name", "version")
		if in == nil {
			return
		}
		name, named := in["name"].(string)
		number, versioned := in["version"].(json.Number)
		version, invalid := number.Int64()
		if !named || !versioned || invalid != nil || version < 1 {
			reject(w, 400, "invalid_profile")
			return
		}
		view, err = rt.profiles.UpdateProfile(r.Context(), p, iam.ProfileChange{Name: name, Version: version})
	}
	switch {
	case err == nil:
		reply(w, 200, view)
	case errors.Is(err, records.ErrConflict):
		reject(w, 409, "profile_conflict")
	case errors.Is(err, iam.ErrInvalidProfile), errors.Is(err, records.ErrInvalid):
		reject(w, 400, "invalid_profile")
	default:
		iamError(w, err)
	}
}

type invitationResponse struct {
	Login     string    `json:"login"`
	URL       string    `json:"url"`
	ExpiresAt time.Time `json:"expiresAt"`
}

func (rt *Router) issueInvitation(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	if rt.invitations == nil || rt.isAdministrator == nil {
		reject(w, 503, "iam_unavailable")
		return
	}
	if r.URL.RawQuery != "" || len(r.Header.Values("Idempotency-Key")) != 0 {
		reject(w, 400, "invalid_invitation")
		return
	}
	allowed, err := rt.isAdministrator(r.Context(), p)
	if err != nil {
		iamError(w, err)
		return
	}
	if !allowed {
		reject(w, 403, "invitation_forbidden")
		return
	}
	in := profileBody(w, r, "invalid_invitation", "login")
	if in == nil {
		return
	}
	raw, _ := in["login"].(string)
	login, err := iam.NormalizeLogin(raw)
	if err != nil {
		reject(w, 400, "invalid_invitation")
		return
	}
	expires := time.Now().UTC().Truncate(time.Microsecond).Add(iam.InvitationLifetime)
	key, err := rt.invitations.IssueInvitation(r.Context(), p, login, expires)
	switch {
	case errors.Is(err, iam.ErrInvalidInvitation):
		reject(w, 409, "invitation_conflict")
	case errors.Is(err, records.ErrForbidden):
		reject(w, 403, "invitation_forbidden")
	case err != nil:
		iamError(w, err)
	default:
		// The configured origin and fragment match the registration page. No key
		// is written into a request URL, response header or server access log.
		link := rt.origin + "/register#invitationKey=" + url.QueryEscape(key)
		reply(w, 201, invitationResponse{login, link, expires})
	}
}
