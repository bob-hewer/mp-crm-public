package cli

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net/http"
	"os"
	"sync"
	"time"
)

var ErrAlreadyRunning = errors.New("already_running: another instance owns the runtime directory")

// ChildCollisionExit lets the parent recognize a startup race before a
// competing server is ready to identify itself over the socket.
const ChildCollisionExit = 73

const (
	shutdownGrace      = 10 * time.Second
	startupTimeout     = 30 * time.Second
	statusInterval     = 100 * time.Millisecond
	waitingForCommands = "Waiting for active commands"
	shuttingDown       = "Shutting down"
)

// Server is the long-lived CLI mode. One instance owns one listener and the
// contexts of ordinary commands accepted on it.
type Server struct {
	cli            *CLI
	socket         string
	instanceID     string
	started        time.Time
	http           *http.Server
	dispatcher     *dispatcher
	cancelOrdinary context.CancelFunc
	stopping       chan struct{}
	drained        chan struct{}
	grace          time.Duration

	mu       sync.Mutex
	deadline time.Time
	drainErr error // published by closing drained
}

func newServerMode(c *CLI, socket string) *Server {
	return &Server{
		cli:        c,
		dispatcher: newCommandDispatcher(c.commands, c),
		socket:     socket,
		instanceID: rand.Text(),
		stopping:   make(chan struct{}),
		drained:    make(chan struct{}),
		grace:      shutdownGrace,
	}
}

func (s *Server) subscribe() error {
	return errors.Join(
		s.cli.Subscribe(Status, s.status),
		s.cli.Subscribe(Shutdown, s.shutdown),
		s.cli.Subscribe(EchoCommand, s.echo),
	)
}

func (s *Server) run(ctx context.Context) (int, error) {
	ordinary, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := s.dispatcher.prepare(ordinary); err != nil {
		return 1, err
	}
	s.cancelOrdinary = cancel
	s.http = newServer(s.dispatcher)
	s.http.ErrorLog = s.cli.console
	lock, listener, err := listenPrivate(s.socket)
	if err != nil {
		if errors.Is(err, ErrAlreadyRunning) && os.Getenv("MPCRM_DETACHED_START") == "1" {
			return ChildCollisionExit, err
		}
		return 1, err
	}
	defer lock.Close()
	defer listener.Close()
	s.started = time.Now()
	served := make(chan error, 1)
	go func() { served <- s.http.Serve(listener) }()
	s.cli.console.Printf("Control interface ready on %s", s.socket)
	var serveErr error
	select {
	case <-ctx.Done():
		s.requestShutdown()
	case <-s.stopping:
	case serveErr = <-served:
		served = nil
		s.requestShutdown()
	}
	err = s.drainAndClose()
	if served != nil {
		serveErr = <-served
	}
	if !errors.Is(serveErr, http.ErrServerClosed) {
		err = errors.Join(err, serveErr)
	}
	if err != nil {
		return 1, err
	}
	return 0, nil
}

func (s *Server) requestShutdown() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.deadline.IsZero() {
		return
	}
	s.deadline = time.Now().Add(s.grace)
	s.cancelOrdinary()
	s.cli.console.Print(waitingForCommands)
	close(s.stopping)
}

func (s *Server) drainAndClose() error {
	// Give active requests a single fixed budget. Its final slice lets a
	// shutdown caller receive an error even when an ordinary handler stalls.
	reserve := min(s.grace/4, time.Second)
	ordinary, finish := context.WithDeadline(context.Background(), s.deadline.Add(-reserve))
	s.drainErr = s.dispatcher.Drain(ordinary)
	finish()
	if s.drainErr == nil {
		s.cli.console.Print(shuttingDown)
	}
	close(s.drained)
	// Shutdown handlers can now flush terminal replies. Waiting for them before
	// closing drained would make those handlers wait for their own completion.
	remaining, cancel := context.WithDeadline(context.Background(), s.deadline)
	defer cancel()
	err := s.http.Shutdown(remaining)
	if err != nil {
		err = errors.Join(err, s.http.Close())
	}
	return errors.Join(s.drainErr, err)
}

func (s *Server) status(ctx context.Context, _ StatusArgs) error {
	s.mu.Lock()
	state := "ready"
	if !s.deadline.IsZero() {
		state = "stopping"
	}
	s.mu.Unlock()
	uptime := time.Since(s.started).Milliseconds()
	version := s.cli.commands.Version()
	reply := Reply{
		Message: fmt.Sprintf("Application %s | PID %d | Protocol %d | Uptime %d ms", state, os.Getpid(), version, uptime),
		Data: map[string]any{
			"instanceId":       s.instanceID,
			"pid":              os.Getpid(),
			"protocolVersion":  version,
			"applicationState": state,
			"uptimeMs":         uptime,
		},
	}
	return s.cli.endReply(ctx, reply)
}

func (s *Server) shutdown(ctx context.Context, _ ShutdownArgs) error {
	// The server owns cleanup even if this caller disconnects during its first
	// write. Each caller gets its own progress and terminal frame.
	s.requestShutdown()
	out, err := s.commandStream(ctx)
	if err != nil {
		return err
	}
	if err = out.emit("log", waitingForCommands, map[string]any{}); err != nil {
		return err
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-s.drained:
	}
	if s.drainErr != nil {
		return &CommandError{Code: "SHUTDOWN_FAILED", Message: s.drainErr.Error()}
	}
	return s.finishCommand(ctx, Reply{
		Message: shuttingDown,
		Data:    map[string]any{"state": "stopping", "pid": os.Getpid(), "instanceId": s.instanceID},
	}, 0)
}
