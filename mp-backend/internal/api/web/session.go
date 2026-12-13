package web

import (
	"crypto/subtle"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"mpcrm/internal/iam"
)

type loginRequest struct {
	Login      *string `json:"login"`
	Password   *string `json:"password"`
	RememberMe bool    `json:"rememberMe"`
}
type csrfResponse struct {
	CSRFToken string `json:"csrfToken"`
}
type sessionResponse struct {
	SubjectID string `json:"subjectId"`
	CSRFToken string `json:"csrfToken"`
}

func (rt *Router) cookie(name, value string) *http.Cookie {
	if rt.secure {
		name = "__Host-" + name
	}
	return &http.Cookie{Name: name + rt.cookieSuffix, Value: value, Path: "/", HttpOnly: true, Secure: rt.secure, SameSite: http.SameSiteLaxMode}
}

const challengeCookie = "mpcrm-login-challenge"
const sessionCookie = "mpcrm-session"

func (rt *Router) credential(r *http.Request, name string) string {
	cs := r.CookiesNamed(rt.cookie(name, "").Name)
	if len(cs) != 1 {
		return ""
	}
	return cs[0].Value
}
func (rt *Router) expire(w http.ResponseWriter, name string) {
	c := rt.cookie(name, "")
	c.MaxAge = -1
	http.SetCookie(w, c)
}
func (rt *Router) issue(w http.ResponseWriter, name string, g iam.Grant) bool {
	return rt.issueCookie(w, name, g, false)
}
func (rt *Router) issueCookie(w http.ResponseWriter, name string, g iam.Grant, remember bool) bool {
	c := rt.cookie(name, g.Token)
	if remember {
		if g.ExpiresAt.IsZero() {
			reject(w, 503, "iam_unavailable")
			return false
		}
		c.Expires = g.ExpiresAt.UTC()
	}
	if g.Token == "" || g.CSRFToken == "" || c.Valid() != nil {
		reject(w, 503, "iam_unavailable")
		return false
	}
	http.SetCookie(w, c)
	return true
}

func loginError(w http.ResponseWriter, err error) {
	var detail *iam.LoginRejection
	if !errors.As(err, &detail) {
		iamError(w, err)
		return
	}
	status, code := http.StatusUnauthorized, "unauthorized"
	if errors.Is(err, iam.ErrLoginThrottled) {
		status, code = http.StatusTooManyRequests, "too_many_login_attempts"
	}
	if detail.RetryAfterSeconds > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(detail.RetryAfterSeconds))
	}
	reply(w, status, struct {
		Error               string `json:"error"`
		RemainingAttempts   int    `json:"remainingAttempts,omitempty"`
		RetryAfterSeconds   int    `json:"retryAfterSeconds,omitempty"`
		RequiresManualReset bool   `json:"requiresManualReset,omitempty"`
	}{code, detail.RemainingAttempts, detail.RetryAfterSeconds, detail.RequiresManualReset})
}

func (rt *Router) loginChallenge(w http.ResponseWriter, r *http.Request) {
	if rt.passwords == nil {
		reject(w, 503, "iam_unavailable")
		return
	}
	ip, err := rt.clientIP.Addr(r)
	if err != nil {
		iamError(w, err)
		return
	}
	g, err := rt.passwords.PrepareLogin(r.Context(), ip)
	if err != nil {
		loginError(w, err)
		return
	}
	if rt.issue(w, challengeCookie, g) {
		reply(w, 200, csrfResponse{g.CSRFToken})
	}
}
func csrfOK(r *http.Request, expected string) bool {
	supplied := single(r.Header, "X-CSRF-Token")
	return expected != "" && subtle.ConstantTimeCompare([]byte(supplied), []byte(expected)) == 1
}
func (rt *Router) login(w http.ResponseWriter, r *http.Request) {
	token := rt.credential(r, challengeCookie)
	if token == "" || single(r.Header, "X-CSRF-Token") == "" {
		reject(w, 403, "invalid_csrf")
		return
	}
	if rt.passwords == nil {
		reject(w, 503, "iam_unavailable")
		return
	}
	expected, err := rt.passwords.ChallengeCSRF(r.Context(), token)
	if errors.Is(err, iam.ErrInvalidCredential) {
		reject(w, 403, "invalid_csrf")
		return
	}
	if err != nil {
		iamError(w, err)
		return
	}
	if !csrfOK(r, expected) {
		reject(w, 403, "invalid_csrf")
		return
	}
	var in loginRequest
	if !decodeBody(w, r, &in, "invalid_login_request") {
		return
	}
	if in.Login == nil || in.Password == nil {
		reject(w, 400, "invalid_login_request")
		return
	}
	ip, err := rt.clientIP.Addr(r)
	if err != nil {
		iamError(w, err)
		return
	}
	g, err := rt.passwords.Login(r.Context(), ip, token, *in.Login, *in.Password)
	if err != nil {
		loginError(w, err)
		return
	}
	if g.Token == token {
		reject(w, 503, "iam_unavailable")
		return
	}
	if rt.issueCookie(w, sessionCookie, g, in.RememberMe) {
		rt.expire(w, challengeCookie)
		reply(w, 200, csrfResponse{g.CSRFToken})
	}
}

// lookupSession validates a browser credential without changing a cookie or writing a response.
func (rt *Router) lookupSession(r *http.Request) (string, iam.Session, error) {
	token := rt.credential(r, sessionCookie)
	if token == "" {
		return "", iam.Session{}, iam.ErrInvalidCredential
	}
	if rt.sessions == nil {
		return "", iam.Session{}, errors.New("session service unavailable")
	}
	s, err := rt.sessions.AuthenticateSession(r.Context(), token)
	if err != nil {
		return "", iam.Session{}, err
	}
	if strings.TrimSpace(s.Principal.SubjectID) == "" || s.Principal.KeyID != "" || s.CSRFToken == "" {
		return "", iam.Session{}, errors.New("incomplete or non-session IAM identity")
	}
	return token, s, nil
}

func (rt *Router) session(w http.ResponseWriter, r *http.Request) {
	_, s, err := rt.lookupSession(r)
	if err != nil {
		iamError(w, err)
		return
	}
	reply(w, 200, sessionResponse{s.Principal.SubjectID, s.CSRFToken})
}
func (rt *Router) logout(w http.ResponseWriter, r *http.Request) {
	token, s, err := rt.lookupSession(r)
	if err != nil {
		iamError(w, err)
		return
	}
	if !csrfOK(r, s.CSRFToken) {
		reject(w, 403, "invalid_csrf")
		return
	}
	if err := rt.sessions.Logout(r.Context(), token); err != nil {
		iamError(w, err)
		return
	}
	rt.expire(w, sessionCookie)
	w.WriteHeader(http.StatusNoContent)
}
