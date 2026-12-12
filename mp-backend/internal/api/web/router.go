// Package web owns the HTTP contract released with the browser client.
package web

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strings"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/clientip"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/core/storage/httpapi"
	"mpcrm/internal/iam"
)

// PasswordLogin owns the one-use login challenge and credential verification.
type PasswordLogin interface {
	PrepareLogin(context.Context, netip.Addr) (iam.Grant, error)
	ChallengeCSRF(context.Context, string) (string, error)
	Login(ctx context.Context, ip netip.Addr, challenge, login, password string) (iam.Grant, error)
}

// Sessions validates issued sessions and durably revokes them on logout.
type Sessions interface {
	AuthenticateSession(context.Context, string) (iam.Session, error)
	Logout(context.Context, string) error
}

type Registration interface {
	Available(context.Context) (bool, error)
	Register(ctx context.Context, login, password string, invitationKey *string) error
}

// Providers are independent so restored sessions work before account provisioning is available.
type Providers struct {
	Preferences       PreferenceStore
	Jobs              JobServices
	ClientIP          *clientip.Resolver
	LoginRestrictions LoginRestrictions
	StorageFolders    storage.FolderBrowser
	Storage           httpapi.AdminProvider
	RecordAPI         *recordhttp.Handler
	Ready             func() bool
	Sessions          Sessions
	Login             PasswordLogin
	Registration      Registration
	Metadata          Metadata
	RecordKeys        RecordKeys
	RecordACL         RecordACL
	CanAccessResource func(context.Context, iam.Principal, string, string, string) (bool, error)
	IsAdministrator   func(context.Context, iam.Principal) (bool, error)
}

type Router struct {
	preferences       PreferenceStore
	jobs              JobServices
	clientIP          *clientip.Resolver
	loginRestrictions LoginRestrictions
	storage           httpapi.Admin
	records           *recordhttp.Handler
	ready             func() bool
	passwords         PasswordLogin
	registration      Registration
	metadataProvider  Metadata
	recordKeys        RecordKeys
	acl               RecordACL
	canAccessResource func(context.Context, iam.Principal, string, string, string) (bool, error)
	isAdministrator   func(context.Context, iam.Principal) (bool, error)
	cookieSuffix      string
	origin            string
	sessions          Sessions
	secure            bool
}

func NewRouter(trustedOrigin string, p Providers) *Router {
	// Browser cookies do not distinguish ports. Scope their names to this deployment.
	sum := sha256.Sum256([]byte(trustedOrigin))
	return &Router{preferences: p.Preferences, jobs: p.Jobs, clientIP: p.ClientIP, loginRestrictions: p.LoginRestrictions,
		storage: httpapi.Admin{
			Provider: p.Storage, Folders: p.StorageFolders, CanAccessResource: p.CanAccessResource, SettingsAction: settingsAction,
			Decode: decodeLimitedBody, JSON: reply, Error: reject,
		},
		records: p.RecordAPI,
		origin:  trustedOrigin, secure: !strings.HasPrefix(trustedOrigin, "http://"), cookieSuffix: "-" + hex.EncodeToString(sum[:8]),
		ready: p.Ready, passwords: p.Login, registration: p.Registration, sessions: p.Sessions,
		metadataProvider: p.Metadata, canAccessResource: p.CanAccessResource, isAdministrator: p.IsAdministrator, recordKeys: p.RecordKeys, acl: p.RecordACL,
	}
}

func (rt *Router) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Add("Vary", "Origin")
	var method string
	var action http.HandlerFunc
	switch r.URL.Path {
	case "/theme":
		method, action = "GET", rt.sessionAction(rt.theme)
	case "/admin/theme", "/theme/preferences":
		method, action = "PUT", rt.sessionAction(rt.theme)
	case "/admin/iam/login-ip/reset":
		method, action = "POST", rt.resetLoginIP
	case "/admin/metadata":
		method, action = "GET, POST", rt.adminMetadata
	case "/iam/register":
		method, action = "GET, POST", rt.register
	case "/iam/auth":
		method, action = "GET", rt.auth
	case "/iam/login/challenge":
		method, action = "POST", rt.loginChallenge
	case "/iam/login":
		method, action = "POST", rt.login
	case "/iam/session":
		method, action = "GET", rt.session
	case "/iam/logout":
		method, action = "POST", rt.logout
	default:
		var matched bool
		method, action, matched = rt.recordKeyRoute(r.URL.Path)
		if !matched {
			method, action, matched = rt.jobRoute(r.URL.Path)
		}
		if !matched {
			var operation func(http.ResponseWriter, *http.Request, iam.Principal)
			method, operation, matched = rt.storage.Match(r.URL.Path)
			if matched {
				action = rt.sessionAction(operation)
			}
		}
		if !matched {
			if key, ok := strings.CutPrefix(r.URL.Path, roleACLPrefix); ok && key != "" && !strings.Contains(key, "/") {
				method, action, matched = "GET, PUT", rt.adminACL, true
			} else if object, ok := strings.CutPrefix(r.URL.Path, aclPrefix); ok && object != "" && !strings.Contains(object, "/") {
				method, action, matched = "GET, PUT", rt.adminACL, true
			}
		}
		if !matched && rt.records != nil {
			if route, ok := recordhttp.Match(r.URL.Path); ok && !route.IntegrationOnly() {
				method, matched = route.Methods, true
				action = func(w http.ResponseWriter, r *http.Request) { rt.serveRecord(w, r, route) }
			}
		}
		if !matched {
			reject(w, 404, "not_found")
			return
		}
	}
	if r.Method == "OPTIONS" {
		rt.preflight(w, r, method)
		return
	}
	if rt.origin != "" && single(r.Header, "Origin") == rt.origin {
		rt.allowOrigin(w)
	}
	if !slices.Contains(strings.Split(method, ", "), r.Method) {
		w.Header().Set("Allow", method+", OPTIONS")
		reject(w, 405, "method_not_allowed")
		return
	}
	// A web client may never select its identity through an Authorization header.
	if len(r.Header.Values("Authorization")) != 0 {
		reject(w, 401, "unauthorized")
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead && !rt.sameOrigin(r) {
		reject(w, 403, "untrusted_origin")
		return
	}
	if rt.ready != nil && !rt.ready() {
		reject(w, http.StatusServiceUnavailable, "iam_unavailable")
		return
	}
	action(w, r)
}

// sessionAction authenticates the browser and checks its CSRF token before mutation.
func (rt *Router) sessionAction(operation func(http.ResponseWriter, *http.Request, iam.Principal)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		_, sess, err := rt.lookupSession(r)
		if err != nil {
			iamError(w, err)
			return
		}
		if r.Method != http.MethodGet && !csrfOK(r, sess.CSRFToken) {
			reject(w, 403, "invalid_csrf")
			return
		}
		operation(w, r, sess.Principal)
	}
}

func single(h http.Header, name string) string {
	values := h.Values(name)
	if len(values) != 1 {
		return ""
	}
	return values[0]
}
func (rt *Router) sameOrigin(r *http.Request) bool {
	if rt.origin == "" {
		return false
	}
	if len(r.Header.Values("Origin")) != 0 {
		return single(r.Header, "Origin") == rt.origin
	}
	u, err := url.Parse(single(r.Header, "Referer"))
	return err == nil && u.User == nil && u.Host != "" && u.Scheme+"://"+u.Host == rt.origin
}
func (rt *Router) allowOrigin(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", rt.origin)
	w.Header().Set("Access-Control-Allow-Credentials", "true")
}
func (rt *Router) preflight(w http.ResponseWriter, r *http.Request, method string) {
	w.Header().Add("Vary", "Access-Control-Request-Method")
	w.Header().Add("Vary", "Access-Control-Request-Headers")
	if rt.origin == "" || single(r.Header, "Origin") != rt.origin || !slices.Contains(strings.Split(method, ", "), single(r.Header, "Access-Control-Request-Method")) {
		reject(w, 403, "preflight_denied")
		return
	}
	for _, line := range r.Header.Values("Access-Control-Request-Headers") {
		for _, token := range strings.Split(line, ",") {
			switch strings.ToLower(strings.TrimSpace(token)) {
			case "content-type", "x-csrf-token", "idempotency-key":
			default:
				reject(w, 403, "preflight_denied")
				return
			}
		}
	}
	rt.allowOrigin(w)
	w.Header().Set("Access-Control-Allow-Methods", method)
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-CSRF-Token, Idempotency-Key")
	w.WriteHeader(http.StatusNoContent)
}
func reply(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
func reject(w http.ResponseWriter, status int, code string) {
	reply(w, status, struct {
		Error string `json:"error"`
	}{code})
}
func iamError(w http.ResponseWriter, err error) {
	if errors.Is(err, iam.ErrLoginThrottled) {
		reject(w, http.StatusTooManyRequests, "too_many_login_attempts")
		return
	}
	if errors.Is(err, iam.ErrInvalidCredential) {
		reject(w, 401, "unauthorized")
		return
	}
	reject(w, 503, "iam_unavailable")
}
