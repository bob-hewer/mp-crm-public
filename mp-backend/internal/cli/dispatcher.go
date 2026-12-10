package cli

import (
	"context"
	"errors"
	"fmt"
	"log"
	"sync"
	"time"
)

// dispatcher binds a validated catalog to services. Stopping the application
// cancels ordinary operations while lifecycle requests can finish their reply.
type dispatcher struct {
	catalog     *Catalog
	handlers    map[string]wireHandler
	ordinary    context.Context
	writeBudget time.Duration
	mu          sync.Mutex
	active      int
	drained     chan struct{}
}

func newDispatcher(c *Catalog, handlers map[string]wireHandler, ordinary context.Context) (*dispatcher, error) {
	if c == nil || ordinary == nil {
		return nil, errors.New("dispatcher requires a catalog and application context")
	}
	bound := make(map[string]wireHandler)
	for _, name := range c.Names() {
		cmd, _ := c.Command(name)
		if cmd.Execution != "remote" {
			continue
		}
		if handlers[name] == nil {
			return nil, fmt.Errorf("missing remote handler for %q", name)
		}
		bound[name] = handlers[name]
	}
	for name := range handlers {
		if bound[name] == nil {
			return nil, fmt.Errorf("handler %q has no remote command", name)
		}
	}
	return &dispatcher{catalog: c, handlers: bound, ordinary: ordinary, writeBudget: writeTimeout}, nil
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

// One stream serializes Emit and terminal writes. Remembering the first error
// prevents a handler from returning success after ignoring an Emit error.
type stream struct {
	mu       sync.Mutex
	ctx      context.Context
	cancel   context.CancelFunc
	send     func([]byte) error
	firstErr error
	broken   bool
	finished bool
}

func (s *stream) write(e Event) error {
	frame, err := frameBytes(e)
	if err != nil {
		return err
	}
	if err := s.send(frame); err != nil {
		s.broken = true
		s.cancel()
		return err
	}
	return nil
}

func (s *stream) emit(code, message string, data map[string]any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.finished {
		return errors.New("handler has returned")
	}
	if s.firstErr != nil {
		return s.firstErr
	}
	if err := s.ctx.Err(); err != nil {
		return err
	}
	s.firstErr = s.write(Event{Type: "event", Event: code, Message: message, Data: data})
	return s.firstErr
}

func (s *stream) finish(reply Reply, handlerErr error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.finished = true
	if s.broken {
		return
	}
	if s.firstErr != nil {
		handlerErr = s.firstErr
	} else if handlerErr == nil {
		handlerErr = s.ctx.Err()
	}
	if handlerErr == nil {
		handlerErr = s.write(success(reply))
		if handlerErr == nil || s.broken {
			return
		}
	}

	var terminal Event
	var expected *CommandError
	switch {
	case errors.Is(handlerErr, context.Canceled), errors.Is(handlerErr, context.DeadlineExceeded):
		terminal = failure("CANCELLED", "Command cancelled")
	case errors.As(handlerErr, &expected) && expected != nil && expected.Code != "" && expected.Message != "":
		terminal = failure(expected.Code, expected.Message)
	default:
		log.Printf("control handler failed: %v", handlerErr)
		terminal = failure("INTERNAL_ERROR", "Command failed internally")
	}
	if err := s.write(terminal); err != nil && !s.broken {
		log.Printf("invalid failure result: %v", err)
		_ = s.write(failure("INTERNAL_ERROR", "Command failed internally"))
	}
}

func invoke(ctx context.Context, handler wireHandler, params map[string]any, emit emitFrame) (data Reply, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("handler panicked: %v", r)
		}
	}()
	return handler(ctx, params, emit)
}
