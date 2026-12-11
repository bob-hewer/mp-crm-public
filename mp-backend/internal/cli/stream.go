package cli

import (
	"context"
	"errors"
	"log"
	"sync"
)

// A stream serializes progress and terminal writes. Remembering the first error
// prevents a handler from returning success after ignoring an output error.
type stream struct {
	owner    *CLI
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

var errCommandEnded = errors.New("command has already ended")

func (s *stream) emit(code, message string, data map[string]any) error {
	return s.respond(Event{Type: "event", Event: code, Message: message, Data: data}, nil)
}

func (s *stream) respond(event Event, console *log.Logger) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.finished {
		return errCommandEnded
	}
	if s.firstErr != nil {
		return s.firstErr
	}
	if err := s.ctx.Err(); err != nil {
		return err
	}
	if console != nil {
		console.Print(event.Message)
	}
	s.firstErr = s.write(event)
	return s.firstErr
}

// end serializes the final write with all previous output. A caller can see
// completion as soon as the flush finishes, even if the subscriber has yet to return.
func (s *stream) end(reply Reply, code int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.finished {
		return errCommandEnded
	}
	s.finished = true
	err := s.firstErr
	if err == nil {
		err = s.ctx.Err()
	}
	if err == nil {
		err = s.write(terminalEvent(reply, code))
	}
	if err != nil && !s.broken {
		s.sendError(err)
	}
	return err
}

func (s *stream) returned(err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.finished || s.broken {
		return
	}
	s.finished = true
	switch {
	case s.firstErr != nil:
		err = s.firstErr
	case err != nil: // Preserve the subscriber's own error.
	case s.ctx.Err() != nil:
		err = s.ctx.Err()
	default:
		err = errors.New("command handler returned without calling End")
	}
	s.sendError(err)
}

// sendError is called under the stream lock and never retries a broken writer.
func (s *stream) sendError(err error) {
	logger := log.Default()
	if s.owner != nil && s.owner.console != nil {
		logger = s.owner.console
	}
	var terminal Event
	var expected *CommandError
	switch {
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		terminal = failure("CANCELLED", "Command cancelled")
	case errors.As(err, &expected) && expected != nil && expected.Code != "" && expected.Message != "":
		terminal = failure(expected.Code, expected.Message)
	default:
		logger.Printf("control handler failed: %v", err)
		terminal = failure("INTERNAL_ERROR", "Command failed internally")
	}
	if err := s.write(terminal); err != nil && !s.broken {
		logger.Printf("invalid failure result: %v", err)
		_ = s.write(failure("INTERNAL_ERROR", "Command failed internally"))
	}
}
