// Package app owns the process and the lifetimes of explicitly started components.
package app

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"sync"
	"time"

	"mpcrm/internal/control"
	"mpcrm/internal/protocol"
)

var ErrAlreadyRunning = errors.New("already_running: another instance owns the runtime directory")

// ChildCollisionExit lets the parent distinguish an expected lock race from
// other startup failures before either process is ready to serve status.
const ChildCollisionExit = 73

const (
	shutdownGrace  = 10 * time.Second
	startupTimeout = 30 * time.Second
	statusInterval = 100 * time.Millisecond
)

// ApplicationHost serves one process instance. Its registry can be extended
// with service methods that use the same manager as status and shutdown.
type ApplicationHost struct {
	catalog        *protocol.Catalog
	components     *ComponentManager
	server         *http.Server
	logger         *log.Logger
	instanceID     string
	started        time.Time
	cancelOrdinary context.CancelFunc
	stopping       chan struct{}
	grace          time.Duration

	mu       sync.Mutex
	deadline time.Time
	pending  map[string]*activation
}

func NewApplicationHost(c *protocol.Catalog, m *ComponentManager, additional map[string]control.Handler, logs io.Writer) (*ApplicationHost, error) {
	ordinary, cancel := context.WithCancel(context.Background())
	host := &ApplicationHost{
		catalog:        c,
		components:     m,
		logger:         log.New(logs, "", log.LstdFlags),
		instanceID:     rand.Text(),
		started:        time.Now(),
		cancelOrdinary: cancel,
		stopping:       make(chan struct{}),
		grace:          shutdownGrace,
	}
	handlers := map[string]control.Handler{"status": host.status, "shutdown": host.shutdown, "echo": echo}
	for name, h := range additional {
		if _, ok := handlers[name]; ok {
			cancel()
			return nil, fmt.Errorf("duplicate command handler: %s", name)
		}
		handlers[name] = h
	}
	dispatcher, err := control.NewDispatcher(c, handlers, ordinary)
	if err != nil {
		cancel()
		return nil, err
	}
	host.server = control.NewServer(dispatcher)
	host.server.ErrorLog = host.logger
	return host, nil
}

// RequestShutdown records one deadline and starts cancellation. The HTTP
// handler can still deliver its acknowledgement while Serve drains.
func (h *ApplicationHost) RequestShutdown() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.deadline.IsZero() {
		return
	}
	h.deadline = time.Now().Add(h.grace)
	h.cancelOrdinary()
	h.pending = h.components.beginShutdown()
	close(h.stopping)
}

func (h *ApplicationHost) status(_ context.Context, _ map[string]any, emit control.Emit) (map[string]any, error) {
	h.mu.Lock()
	state := "ready"
	if !h.deadline.IsZero() {
		state = "stopping"
	}
	components := h.components.Snapshot()
	result := map[string]any{
		"instanceId":       h.instanceID,
		"pid":              int64(os.Getpid()),
		"protocolVersion":  int64(h.catalog.Version()),
		"applicationState": state,
		"uptimeMs":         time.Since(h.started).Milliseconds(),
		"componentCount":   int64(len(components)),
	}
	h.mu.Unlock()
	for _, s := range components {
		if err := emit("component", map[string]any{"name": s.Name, "state": s.State}); err != nil {
			return nil, err
		}
	}
	return result, nil
}

func (h *ApplicationHost) shutdown(context.Context, map[string]any, control.Emit) (map[string]any, error) {
	h.RequestShutdown()
	return map[string]any{"state": "stopping", "pid": int64(os.Getpid()), "instanceId": h.instanceID}, nil
}

func (h *ApplicationHost) Serve(ctx context.Context, listener net.Listener) error {
	lifecycle, cancel := context.WithCancel(context.Background())
	defer cancel()
	h.server.BaseContext = func(net.Listener) context.Context { return lifecycle }
	serving := make(chan error, 1)
	go func() { serving <- h.server.Serve(listener) }()
	h.logger.Printf("Control interface ready on %s", listener.Addr())
	var serveErr error
	select {
	case <-ctx.Done():
		h.RequestShutdown()
	case <-h.stopping:
	case serveErr = <-serving:
		serving = nil
		h.RequestShutdown()
	}
	// Receiving from stopping publishes both the deadline and the activation
	// list. All independent components have already received cancellation.
	<-h.stopping
	drain, finish := context.WithDeadline(context.Background(), h.deadline)
	defer finish()
	cancelAtDeadline := context.AfterFunc(drain, cancel)
	defer cancelAtDeadline()
	err := h.server.Shutdown(drain)
	for name, a := range h.pending {
		if stopErr := waitForStop(drain, a); stopErr != nil {
			err = errors.Join(err, fmt.Errorf("stop component %s: %w", name, stopErr))
		}
	}
	if drain.Err() != nil {
		cancel()
		err = errors.Join(err, fmt.Errorf("shutdown budget exhausted: %w", drain.Err()), h.server.Close())
	}
	if serving != nil {
		serveErr = <-serving
	}
	if !errors.Is(serveErr, http.ErrServerClosed) {
		err = errors.Join(err, serveErr)
	}
	if err != nil {
		h.logger.Printf("Shutdown incomplete: %v", err)
	} else {
		h.logger.Print("Application stopped")
	}
	return err
}

func Run(ctx context.Context, c *protocol.Catalog, socket string, logs io.Writer) error {
	host, err := NewApplicationHost(c, NewComponentManager(nil), nil, logs)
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
