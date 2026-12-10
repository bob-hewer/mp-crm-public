// Package cli binds typed commands to service methods and streams their output.
package cli

import (
	"context"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"sync"
)

// Reply is the single terminal result. Data carries optional machine-readable
// fields independently of the text intended for an operator.
type Reply struct {
	Message string
	Data    map[string]any
}

// CLI binds typed commands to service methods and routes their output.
// Components share this instance. A context selects the destination of a line.
type CLI struct {
	catalog    *Catalog
	console    *log.Logger
	handlers   map[string]wireHandler
	dispatcher *dispatcher
	server     *http.Server

	mu        sync.Mutex
	observers map[*Observation]struct{}
}

func New(c *Catalog, console io.Writer) *CLI {
	return &CLI{
		catalog:   c,
		console:   log.New(console, "", log.LstdFlags),
		handlers:  make(map[string]wireHandler),
		observers: make(map[*Observation]struct{}),
	}
}

func (bus *CLI) Version() int { return bus.catalog.Version() }

// Prepare checks that every remote command has exactly one subscriber before
// the application opens its socket.
func (bus *CLI) Prepare(ordinary context.Context) error {
	dispatcher, err := newDispatcher(bus.catalog, bus.handlers, ordinary)
	if err != nil {
		return err
	}
	bus.dispatcher = dispatcher
	bus.server = newServer(dispatcher)
	bus.server.ErrorLog = bus.console
	return nil
}

func (bus *CLI) Serve(listener net.Listener) error {
	err := bus.server.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

// Shutdown allows the last reply to flush and bounds the lifetime of stalled connections.
func (bus *CLI) Shutdown(ctx context.Context) error {
	if err := bus.server.Shutdown(ctx); err != nil {
		return errors.Join(err, bus.server.Close())
	}
	return nil
}

// Drain waits for ordinary requests, including their last writes. Shutdown
// subscribers remain live to receive cleanup progress and their own result.
func (bus *CLI) Drain(ctx context.Context) error { return bus.dispatcher.Drain(ctx) }

type outputKey struct{}
type outputRoute struct {
	bus  *CLI
	send emitFrame
}

// LifecycleContext marks output from host-owned work, including cleanup after
// a component's own lifetime context has been cancelled.
func (bus *CLI) LifecycleContext(parent context.Context) context.Context {
	return context.WithValue(parent, outputKey{}, outputRoute{bus: bus})
}

func (bus *CLI) Echo(ctx context.Context, message string) error {
	return bus.EchoItem(ctx, "log", message, nil)
}

// Summary records a service's last line locally and returns it for the
// caller's terminal frame. A shared operation may log once and return the
// same Reply to several observers.
func (bus *CLI) Summary(message string, data map[string]any) Reply {
	bus.console.Print(message)
	return Reply{Message: message, Data: data}
}

// EchoItem adds structured fields to the same line in machine-readable output.
// The caller owns data until EchoItem returns.
func (bus *CLI) EchoItem(ctx context.Context, name, message string, data map[string]any) error {
	bus.console.Print(message)
	r, ok := ctx.Value(outputKey{}).(outputRoute)
	if !ok || r.bus != bus {
		return nil
	}
	if data == nil {
		data = map[string]any{}
	}
	if r.send != nil {
		return r.send(name, message, data)
	}
	return bus.publishProgress(name, message, data)
}
