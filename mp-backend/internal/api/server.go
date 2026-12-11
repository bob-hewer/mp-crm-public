// Package api hosts the public TCP listener separately from the Unix CLI socket.
package api

import (
	"context"
	"errors"
	"net"
	"net/http"
	"time"
)

type Server struct {
	http *http.Server
	addr net.Addr
	done chan struct{}
	err  error
}

// Listen binds before returning so an address conflict is a startup error.
func Listen(address string) (*Server, error) {
	ln, err := net.Listen("tcp", address)
	if err != nil {
		return nil, err
	}
	s := &Server{
		http: &http.Server{
			Handler:                      http.NotFoundHandler(),
			DisableGeneralOptionsHandler: true,
			ReadHeaderTimeout:            5 * time.Second,
			ReadTimeout:                  15 * time.Second,
			WriteTimeout:                 15 * time.Second,
			IdleTimeout:                  60 * time.Second,
		},
		addr: ln.Addr(),
		done: make(chan struct{}),
	}
	go func() {
		defer close(s.done)
		if err := s.http.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
			s.err = err
		}
	}()
	return s, nil
}

func (s *Server) Addr() net.Addr { return s.addr }

// Done closes when the listener stops accepting connections.
func (s *Server) Done() <-chan struct{} { return s.done }

// Err reports the serving error after Done closes.
func (s *Server) Err() error { return s.err }

func (s *Server) Shutdown(ctx context.Context) error {
	err := s.http.Shutdown(ctx)
	if err != nil {
		err = errors.Join(err, s.http.Close())
	}
	// Shutdown may be called before the serving goroutine registers its listener.
	<-s.done
	return err
}
