// Package app owns the process and the lifetimes of explicitly started components.
package app

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"sync"
	"time"

	"mpcrm/internal/cli"
)

var ErrAlreadyRunning = errors.New("already_running: another instance owns the runtime directory")

// ChildCollisionExit lets the parent distinguish an expected lock race from
// other startup failures before either process is ready to serve status.
const ChildCollisionExit = 73

const (
	shuttingDown   = "Shutting down"
	shutdownGrace  = 10 * time.Second
	startupTimeout = 30 * time.Second
	statusInterval = 100 * time.Millisecond
)

// ApplicationHost owns the control server, component registry and one
// shutdown operation shared by signals and command subscribers.
type ApplicationHost struct {
	bus        *cli.CLI
	components *ComponentManager

	instanceID     string
	started        time.Time
	cancelOrdinary context.CancelFunc
	lifecycle      context.Context
	stopping       chan struct{}
	finished       chan struct{}
	grace          time.Duration

	mu          sync.Mutex
	deadline    time.Time
	shutdownErr error // published by closing finished
}

func NewApplicationHost(bus *cli.CLI, m *ComponentManager) (*ApplicationHost, error) {
	ordinary, cancel := context.WithCancel(context.Background())
	host := &ApplicationHost{
		bus: bus, components: m, instanceID: rand.Text(), started: time.Now(),
		cancelOrdinary: cancel, lifecycle: bus.LifecycleContext(context.Background()),
		stopping: make(chan struct{}), finished: make(chan struct{}), grace: shutdownGrace,
	}
	if err := errors.Join(
		cli.Status.Subscribe(bus, host.status),
		cli.Shutdown.Subscribe(bus, host.shutdown),
		registerEchoService(bus),
	); err != nil {
		cancel()
		return nil, err
	}
	if err := bus.Prepare(ordinary); err != nil {
		cancel()
		return nil, err
	}
	return host, nil
}

// RequestShutdown records one deadline. Cleanup is independent of the client
// that initiated it; every later request observes the same operation.
func (h *ApplicationHost) RequestShutdown() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.deadline.IsZero() {
		return false
	}
	h.deadline = time.Now().Add(h.grace)
	h.cancelOrdinary()
	close(h.stopping)
	go h.stopComponentsAndCommands()
	return true
}

func (h *ApplicationHost) stopComponentsAndCommands() {
	// Reserve the last slice of the existing deadline for the terminal reply
	// and HTTP drain, including delivery of a failure on cleanup timeout.
	reserve := min(h.grace/4, time.Second)
	cleanup, cancel := context.WithDeadline(h.lifecycle, h.deadline.Add(-reserve))
	defer cancel()
	defer close(h.finished)
	err := h.bus.Echo(h.lifecycle, "Stopping components")
	pending := h.components.beginShutdown(func(state ComponentState) error { return h.reportComponent(h.lifecycle, state) })
	for name, a := range pending {
		if stopErr := waitForStop(cleanup, a); stopErr != nil {
			err = errors.Join(err, fmt.Errorf("stop component %s: %w", name, stopErr))
		}
	}
	err = errors.Join(err, h.bus.Echo(h.lifecycle, "Waiting for active commands"), h.bus.Drain(cleanup))
	if err == nil {
		// The terminal reply carries this final line to every observer, including
		// clients that connect after cleanup. Log it once for this instance.
		err = h.bus.Echo(context.Background(), shuttingDown)
	}
	h.shutdownErr = err
}

func (h *ApplicationHost) status(ctx context.Context, _ cli.StatusArgs) (cli.Reply, error) {
	h.mu.Lock()
	state := "ready"
	if !h.deadline.IsZero() {
		state = "stopping"
	}
	components := h.components.Snapshot()
	uptime := time.Since(h.started).Milliseconds()
	h.mu.Unlock()
	for _, s := range components {
		if err := h.reportComponent(ctx, s); err != nil {
			return cli.Reply{}, err
		}
	}
	message := fmt.Sprintf("Application %s | PID %d | Protocol %d | Uptime %d ms | Components %d", state, os.Getpid(), h.bus.Version(), uptime, len(components))
	return h.bus.Summary(message, map[string]any{
		"instanceId": h.instanceID, "pid": os.Getpid(), "protocolVersion": h.bus.Version(),
		"applicationState": state, "uptimeMs": uptime, "componentCount": len(components),
	}), nil
}

func (h *ApplicationHost) reportComponent(ctx context.Context, s ComponentState) error {
	return h.bus.EchoItem(ctx, "component", fmt.Sprintf("Component %s: %s", s.Name, s.State), map[string]any{"name": s.Name, "state": s.State})
}

func (h *ApplicationHost) shutdown(ctx context.Context, _ cli.ShutdownArgs) (cli.Reply, error) {
	observer := h.bus.ObserveShutdown(ctx)
	defer observer.Close()
	if !h.RequestShutdown() {
		if err := h.bus.Echo(ctx, "Shutdown already in progress"); err != nil {
			return cli.Reply{}, err
		}
	}
	if err := observer.Forward(ctx, h.finished); err != nil {
		return cli.Reply{}, err
	}
	if h.shutdownErr != nil {
		return cli.Reply{}, &cli.CommandError{Code: "SHUTDOWN_FAILED", Message: h.shutdownErr.Error()}
	}
	return cli.Reply{Message: shuttingDown, Data: map[string]any{"state": "stopping", "pid": os.Getpid(), "instanceId": h.instanceID}}, nil
}

func (h *ApplicationHost) Serve(ctx context.Context, listener net.Listener) error {
	serving := make(chan error, 1)
	go func() { serving <- h.bus.Serve(listener) }()
	_ = h.bus.Echo(context.Background(), fmt.Sprintf("Control interface ready on %s", listener.Addr()))

	var serveErr error
	select {
	case <-ctx.Done():
		h.RequestShutdown()
	case <-h.stopping:
	case serveErr = <-serving:
		serving = nil
		h.RequestShutdown()
	}
	<-h.stopping
	drain, finish := context.WithDeadline(context.Background(), h.deadline)
	defer finish()
	var err error
	select {
	case <-h.finished:
		err = h.shutdownErr
	case <-drain.Done():
		err = drain.Err()
	}
	// The shutdown handler waits only for business work above. It may now
	// finish writing its reply while http.Server.Shutdown drains all requests.
	err = errors.Join(err, h.bus.Shutdown(drain))
	if drain.Err() != nil {
		err = errors.Join(err, fmt.Errorf("shutdown budget exhausted: %w", drain.Err()))
	}
	if serving != nil {
		serveErr = <-serving
	}
	err = errors.Join(err, serveErr)
	if err != nil {
		_ = h.bus.Echo(context.Background(), fmt.Sprintf("Shutdown incomplete: %v", err))
	}
	return err
}

func Run(ctx context.Context, c *cli.Catalog, socket string, logs io.Writer) error {
	bus := cli.New(c, logs)
	manager := NewComponentManager(bus.LifecycleContext(context.Background()), nil)
	host, err := NewApplicationHost(bus, manager)
	if err != nil {
		return err
	}
	defer host.cancelOrdinary()
	lock, listener, err := listenPrivate(socket)
	if err != nil {
		return err
	}
	defer lock.Close()
	defer listener.Close()
	return host.Serve(ctx, listener)
}
