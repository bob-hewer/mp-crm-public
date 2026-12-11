package web

import (
	"context"
	"errors"
	"net/http"
	"net/netip"

	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

// LoginRestrictions verifies the live administrator in the reset transaction.
type LoginRestrictions interface {
	ResetLoginIP(context.Context, iam.Principal, netip.Addr) error
}
type loginIPRequest struct{ ip netip.Addr }

func (b *loginIPRequest) UnmarshalJSON(raw []byte) error {
	m, err := jsonutil.ParseObject(raw)
	if err != nil || len(m) != 1 {
		return errors.New("expected one IP address")
	}
	value, _ := m["ip"].(string)
	ip, err := netip.ParseAddr(value)
	var ok bool
	if b.ip, ok = iam.LoginAddress(ip); err != nil || !ok {
		return errors.New("invalid IP address")
	}
	return nil
}
func (rt *Router) resetLoginIP(w http.ResponseWriter, r *http.Request) {
	_, session, err := rt.lookupSession(r)
	if err != nil {
		iamError(w, err)
		return
	}
	if !csrfOK(r, session.CSRFToken) {
		reject(w, http.StatusForbidden, "invalid_csrf")
		return
	}
	var input loginIPRequest
	if !decodeBody(w, r, &input, "invalid_login_ip") {
		return
	}
	if rt.loginRestrictions == nil {
		reject(w, 503, "iam_unavailable")
		return
	}
	err = rt.loginRestrictions.ResetLoginIP(r.Context(), session.Principal, input.ip)
	if errors.Is(err, iam.ErrLoginResetForbidden) {
		reject(w, 403, "login_reset_forbidden")
		return
	}
	if err != nil {
		iamError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
