package web

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"

	"mpcrm/internal/iam"
)

type loginRequest struct {
	Login    string `json:"login"`
	Password string `json:"password"`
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

const preloginCookie = "mpcrm-prelogin"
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
	c := rt.cookie(name, g.Token)
	if g.Token == "" || g.CSRFToken == "" || c.Valid() != nil {
		reject(w, 503, "iam_unavailable")
		return false
	}
	http.SetCookie(w, c)
	return true
}
func (rt *Router) prelogin(w http.ResponseWriter, r *http.Request) {
	if rt.sessions == nil {
		reject(w, 503, "iam_unavailable")
		return
	}
	g, err := rt.sessions.PrepareLogin(r.Context())
	if err != nil {
		iamError(w, err)
		return
	}
	if rt.issue(w, preloginCookie, g) {
		reply(w, 200, csrfResponse{g.CSRFToken})
	}
}
func csrfOK(r *http.Request, expected string) bool {
	supplied := single(r.Header, "X-CSRF-Token")
	return expected != "" && subtle.ConstantTimeCompare([]byte(supplied), []byte(expected)) == 1
}
func (rt *Router) login(w http.ResponseWriter, r *http.Request) {
	token := rt.credential(r, preloginCookie)
	if token == "" || single(r.Header, "X-CSRF-Token") == "" {
		reject(w, 403, "invalid_csrf")
		return
	}
	if rt.sessions == nil {
		reject(w, 503, "iam_unavailable")
		return
	}
	expected, err := rt.sessions.ChallengeCSRF(r.Context(), token)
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
	typ, _, err := mime.ParseMediaType(single(r.Header, "Content-Type"))
	if err != nil || typ != "application/json" {
		reject(w, 415, "unsupported_media_type")
		return
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	dec.DisallowUnknownFields()
	var in loginRequest
	err = dec.Decode(&in)
	if err == nil {
		var extra any
		err = dec.Decode(&extra)
		if errors.Is(err, io.EOF) {
			err = nil
		} else if err == nil {
			err = errors.New("extra input")
		}
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		reject(w, 413, "request_too_large")
		return
	}
	if err != nil || in.Login == "" || in.Password == "" {
		reject(w, 400, "invalid_login_request")
		return
	}
	g, err := rt.sessions.Login(r.Context(), token, in.Login, in.Password)
	if err != nil {
		iamError(w, err)
		return
	}
	if g.Token == token {
		reject(w, 503, "iam_unavailable")
		return
	}
	if rt.issue(w, sessionCookie, g) {
		rt.expire(w, preloginCookie)
		reply(w, 200, csrfResponse{g.CSRFToken})
	}
}
func (rt *Router) authenticated(w http.ResponseWriter, r *http.Request) (string, iam.Session, bool) {
	token := rt.credential(r, sessionCookie)
	if token == "" {
		reject(w, 401, "unauthorized")
		return "", iam.Session{}, false
	}
	if rt.sessions == nil {
		reject(w, 503, "iam_unavailable")
		return "", iam.Session{}, false
	}
	s, err := rt.sessions.AuthenticateSession(r.Context(), token)
	if err != nil {
		iamError(w, err)
		return "", iam.Session{}, false
	}
	if strings.TrimSpace(s.Principal.SubjectID) == "" || s.Principal.KeyID != "" || s.CSRFToken == "" {
		reject(w, 503, "iam_unavailable")
		return "", iam.Session{}, false
	}
	return token, s, true
}
func (rt *Router) session(w http.ResponseWriter, r *http.Request) {
	_, s, ok := rt.authenticated(w, r)
	if ok {
		reply(w, 200, sessionResponse{s.Principal.SubjectID, s.CSRFToken})
	}
}
func (rt *Router) logout(w http.ResponseWriter, r *http.Request) {
	token, s, ok := rt.authenticated(w, r)
	if !ok {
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
