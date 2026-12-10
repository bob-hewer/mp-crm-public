package control

import (
	"context"
	"errors"
	"fmt"
	"log"
	"sync"
	"time"

	"mpcrm/internal/protocol"
)

// Dispatcher binds a validated catalog to services. Stopping the application
// cancels ordinary operations while lifecycle requests can finish their reply.
type Dispatcher struct {
	catalog     *protocol.Catalog
	handlers    map[string]Handler
	ordinary    context.Context
	writeBudget time.Duration
}

func NewDispatcher(c *protocol.Catalog, handlers map[string]Handler, ordinary context.Context) (*Dispatcher, error) {
	if c == nil || ordinary == nil {
		return nil, errors.New("dispatcher requires a catalog and application context")
	}
	bound := make(map[string]Handler)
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
	return &Dispatcher{catalog: c, handlers: bound, ordinary: ordinary, writeBudget: writeTimeout}, nil
}

// One stream serializes Emit and terminal writes. Remembering the first error
// prevents a handler from returning success after ignoring an Emit error.
type stream struct {
	mu       sync.Mutex
	command  protocol.Command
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

func (s *stream) emit(code string, data map[string]any) error {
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
	msg, ok := s.command.Events[code]
	if !ok {
		s.firstErr = fmt.Errorf("undeclared event %q", code)
	} else {
		var values map[string]any
		values, s.firstErr = validate(msg, data)
		if s.firstErr == nil {
			s.firstErr = s.write(Event{Type: "event", Event: code, Data: values})
		}
	}
	return s.firstErr
}

func validate(msg protocol.Message, data map[string]any) (map[string]any, error) {
	if data == nil {
		return nil, errors.New("data must be an object")
	}
	return msg.Validate(data)
}

func (s *stream) finish(data map[string]any, handlerErr error) {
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
		var values map[string]any
		values, handlerErr = validate(*s.command.Result, data)
		if handlerErr == nil {
			handlerErr = s.write(success(values))
			if handlerErr == nil || s.broken {
				return
			}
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

func invoke(ctx context.Context, handler Handler, params Params, emit Emit) (data map[string]any, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("handler panicked: %v", r)
		}
	}()
	return handler(ctx, params, emit)
}
