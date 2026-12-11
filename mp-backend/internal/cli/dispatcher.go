package cli

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"
)

// A server owns its command subscribers. The handler map is mutable until
// prepare succeeds, then read-only for the lifetime of the HTTP listener.
type dispatcher struct {
	owner       *CLI
	commands    *commands
	handlers    map[string]wireHandler
	ordinary    context.Context
	writeBudget time.Duration
	mu          sync.Mutex
	active      int
	drained     chan struct{}
}

func newCommandDispatcher(commands *commands, owner *CLI) *dispatcher {
	return &dispatcher{
		commands:    commands,
		owner:       owner,
		handlers:    make(map[string]wireHandler),
		writeBudget: writeTimeout,
	}
}

func (d *dispatcher) subscribe(name string, handler wireHandler) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.ordinary != nil {
		return errors.New("command registration is closed")
	}
	cmd, ok := d.commands.Command(name)
	if !ok || cmd.Execution != "remote" {
		return fmt.Errorf("unknown remote command %q", name)
	}
	if handler == nil {
		return fmt.Errorf("missing handler for %q", name)
	}
	if _, ok := d.handlers[name]; ok {
		return fmt.Errorf("duplicate subscriber for %q", name)
	}
	d.handlers[name] = handler
	return nil
}

// An incomplete registry stays open so the owner can register its missing
// subscribers. Installing the ordinary context seals it before Serve begins.
func (d *dispatcher) prepare(ordinary context.Context) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.ordinary != nil {
		return errors.New("command registration is closed")
	}
	if ordinary == nil {
		return errors.New("dispatcher requires an application context")
	}
	for _, name := range d.commands.Names() {
		cmd, _ := d.commands.Command(name)
		if cmd.Execution == "remote" && d.handlers[name] == nil {
			return fmt.Errorf("missing remote handler for %q", name)
		}
	}
	d.ordinary = ordinary
	return nil
}

// Drain seals ordinary admission and waits for every admitted handler's final
// write. Lifecycle requests stay available until the HTTP server shuts down.
func (d *dispatcher) Drain(ctx context.Context) error {
	d.mu.Lock()
	if d.drained == nil {
		d.drained = make(chan struct{})
		if d.active == 0 {
			close(d.drained)
		}
	}
	done := d.drained
	d.mu.Unlock()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (d *dispatcher) admitOrdinary() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.drained != nil || d.ordinary.Err() != nil {
		return false
	}
	d.active++
	return true
}

func (d *dispatcher) finishOrdinary() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.active--
	if d.active == 0 && d.drained != nil {
		close(d.drained)
	}
}

func (d *dispatcher) dispatch(ctx context.Context, name string, params map[string]any) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("handler panicked: %v", r)
		}
	}()
	return d.handlers[name](ctx, params)
}
