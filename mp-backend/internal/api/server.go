// Package api hosts the public TCP listener separately from the Unix CLI socket.
package api

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"
	"unicode"
)

type Server struct {
	stopSockets func(context.Context) error
	http        *http.Server
	addr        net.Addr
	done        chan struct{}
	err         error
}

// Listen binds before returning so an address conflict is a startup error.
func Listen(address string, web, public http.Handler) (*Server, error) {
	return ListenChecked(address, web, public, nil)
}

// ListenChecked reserves the real socket before committing a startup change.
// No request can observe the trial handlers before the check succeeds.
func ListenChecked(address string, web, public http.Handler, check func() error) (*Server, error) {
	if web == nil || public == nil {
		return nil, errors.New("both web and public API handlers are required")
	}
	ln, err := net.Listen("tcp", address)
	if err != nil {
		return nil, err
	}
	if check != nil {
		if err := check(); err != nil {
			return nil, errors.Join(err, ln.Close())
		}
	}
	s := &Server{
		http: &http.Server{
			Handler:                      routes(web, public),
			DisableGeneralOptionsHandler: true,
			ReadHeaderTimeout:            5 * time.Second,
			ReadTimeout:                  15 * time.Second,
			WriteTimeout:                 15 * time.Second,
			IdleTimeout:                  60 * time.Second,
		},
		addr: ln.Addr(),
		done: make(chan struct{}),
	}
	if live, ok := web.(interface{ ShutdownSockets(context.Context) error }); ok {
		s.stopSockets = live.ShutdownSockets
	}
	go func() {
		defer close(s.done)
		if err := s.http.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
			s.err = err
		}
	}()
	return s, nil
}

func routes(web, public http.Handler) http.Handler {
	mux := http.NewServeMux()
	mount := func(prefix string, child http.Handler) {
		stripped := http.StripPrefix(prefix, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "" {
				r.URL.Path = "/"
			}
			child.ServeHTTP(w, r)
		}))
		mux.Handle(prefix, stripped)
		mux.Handle(prefix+"/", stripped)
	}
	mount("/api/web", web)
	mount("/api/v1", public)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Reject ambiguous paths before ServeMux can redirect a request into another API.
		if !validPath(r.URL) {
			http.NotFound(w, r)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func validPath(u *url.URL) bool {
	p := u.Path
	if strings.Contains(p, `\`) || strings.IndexFunc(p, unicode.IsControl) >= 0 ||
		strings.Count(p, "/") != strings.Count(u.EscapedPath(), "/") {
		return false
	}
	clean := path.Clean(p)
	return p == clean || (clean != "/" && p == clean+"/")
}

func (s *Server) Addr() net.Addr { return s.addr }

// Done closes when the listener stops accepting connections.
func (s *Server) Done() <-chan struct{} { return s.done }

// Err reports the serving error after Done closes.
func (s *Server) Err() error { return s.err }

func (s *Server) Shutdown(ctx context.Context) error {
	// Hijacked WebSocket connections are outside http.Server.Shutdown.
	var socketErr error
	if s.stopSockets != nil {
		socketErr = s.stopSockets(ctx)
	}
	err := s.http.Shutdown(ctx)
	if err != nil {
		err = errors.Join(err, s.http.Close())
	}
	// Shutdown may be called before the serving goroutine registers its listener.
	<-s.done
	return errors.Join(socketErr, err)
}
