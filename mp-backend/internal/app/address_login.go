package app

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"mpcrm/internal/api"
	"mpcrm/internal/api/web"
	"mpcrm/internal/config"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
	"mpcrm/internal/redis"
)

// While the listener is reserved for a new address, the old tab can read
// progress with its own cookie. Only the new address can issue a login.
// Neither ordinary traffic nor jobs may use a trial database or credentials.
type addressLogin struct {
	previous *config.Settings
	login    web.PasswordLogin
	request  chan struct{}
	done     chan struct{}
	routes   *addressRoutes
}

func newAddressLogin(previous *config.Settings, accounts *postgres.AccountRepository, sessions *iam.SessionManager) *addressLogin {
	a := &addressLogin{previous: previous, request: make(chan struct{}), done: make(chan struct{})}
	a.login = iam.NewPasswordLogin(accounts, func(ctx context.Context, id, ip, agent string) (iam.Grant, error) {
		allowed, err := accounts.IsAdministrator(ctx, iam.Principal{SubjectID: id})
		if err != nil {
			return iam.Grant{}, err
		}
		if !allowed {
			return iam.Grant{}, iam.ErrInvalidCredential
		}
		grant, err := sessions.Issue(ctx, id, ip, agent)
		if err != nil {
			return iam.Grant{}, err
		}
		// Hand off only after successful password verification and durable
		// session issuance. Wait for promotion before returning the cookie.
		select {
		case a.request <- struct{}{}:
			<-a.done
		case <-a.done:
		}
		if a.routes.pending.Load() != nil {
			_ = sessions.Logout(ctx, grant.Token)
			return iam.Grant{}, errLogin
		}
		return grant, nil
	})
	return a
}

func (a *addressLogin) wait(ctx context.Context, server *api.Server, i installation) error {
	defer close(a.done)
	select {
	case <-server.Done():
		return errors.Join(errLogin, server.Err())
	case <-ctx.Done():
		return ctx.Err()
	case <-a.request:
		// Sign-in has just used PostgreSQL. A long wait could have made
		// Redis or its new credentials unavailable since startup.
		cache, err := redis.Open(ctx, i.cfg.Redis)
		if err != nil {
			return err
		}
		defer cache.Close()
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := i.settings.Confirm(); err != nil {
			return config.ErrSettingsConflict
		}
		// Drop the temporary handlers and the previous settings together.
		a.routes.pending.Store(nil)
		return nil
	}
}

func (a *addressLogin) serve(ctx context.Context, server *api.Server, i installation) error {
	i.app.setState("awaiting_address_login", nil)
	if err := a.wait(ctx, server, i); err != nil {
		stop, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		return errors.Join(err, server.Shutdown(stop))
	}
	return nil
}

type addressRoutes struct {
	*web.Router
	pending atomic.Pointer[http.HandlerFunc]
}

func (routes *addressRoutes) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if pending := routes.pending.Load(); pending != nil {
		pending.ServeHTTP(w, r)
		return
	}
	routes.Router.ServeHTTP(w, r)
}

func waitForLogin(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusServiceUnavailable)
}

func (a *addressLogin) handlers(origin string, p web.Providers, public http.Handler) (http.Handler, http.Handler) {
	routes := &addressRoutes{Router: web.NewRouter(origin, p)}
	a.routes = routes
	limited := web.Providers{
		Login: a.login, Sessions: p.Sessions, Registration: p.Registration, Ready: p.Ready,
		ClientIP: p.ClientIP, IsAdministrator: p.IsAdministrator,
	}
	signIn := web.NewRouter(origin, limited)
	previousOrigin := a.previous.Current().HTTPTrustedOrigin
	limited.Environment = systemSettings{Settings: a.previous}
	progress := web.NewRouter(previousOrigin, limited)
	// Both origins come from validated configuration. The proxy must
	// preserve the public Host, including non-default ports.
	next, _ := url.Parse(origin)
	old, _ := url.Parse(previousOrigin)
	pending := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" && (r.URL.Path == "/admin/environment" || r.URL.Path == "/iam/auth") && strings.EqualFold(r.Host, old.Host) {
			// Distinguish two schemes on the same authority.
			if old.Host != next.Host || r.Header.Get("Origin") == previousOrigin || strings.HasPrefix(r.Referer(), previousOrigin+"/") {
				progress.ServeHTTP(w, r)
				return
			}
		}
		switch r.URL.Path {
		case "/iam/login", "/iam/login/challenge":
			if !strings.EqualFold(r.Host, next.Host) {
				w.Header().Set("Cache-Control", "no-store")
				w.WriteHeader(http.StatusForbidden)
				return
			}
		case "/iam/session", "/iam/auth":
			// Reverting to an earlier address can bring back an old cookie.
			// Always offer fresh sign-in, including on a return trip.
			r.Header.Del("Cookie")
		default:
			waitForLogin(w)
			return
		}
		signIn.ServeHTTP(w, r)
	})
	routes.pending.Store(&pending)
	return routes, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if routes.pending.Load() != nil {
			waitForLogin(w)
			return
		}
		public.ServeHTTP(w, r)
	})
}
