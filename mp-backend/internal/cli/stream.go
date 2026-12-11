package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sync"
	"unicode/utf8"
)

// A command owns one synchronized sink. stdout and stderr independently retain
// incomplete UTF-8 suffixes when a writer splits a code point across writes.
type stream struct {
	mu               sync.Mutex
	ctx              context.Context
	cancel           context.CancelFunc
	cwd              string
	send             func([]byte) error
	firstErr         error
	broken, finished bool
	result           json.RawMessage
	stdout, stderr   textWriter
}
type textWriter struct {
	owner *stream
	name  string
	tail  []byte
}

func newStream(ctx context.Context, cancel context.CancelFunc, cwd string, send func([]byte) error) *stream {
	s := &stream{ctx: ctx, cancel: cancel, cwd: cwd, send: send}
	s.stdout = textWriter{owner: s, name: "stdout"}
	s.stderr = textWriter{owner: s, name: "stderr"}
	return s
}

func (s *stream) writable() error {
	if s.finished {
		return errors.New("command has finished")
	}
	if s.firstErr != nil {
		return s.firstErr
	}
	return s.ctx.Err()
}

func (s *stream) write(f Frame) error {
	b, err := frameBytes(f)
	if err == nil {
		err = s.send(b)
		if err != nil {
			s.broken = true
			s.cancel()
		}
	}
	if err != nil && s.firstErr == nil {
		s.firstErr = err
	}
	return err
}

func (w *textWriter) Write(p []byte) (int, error) {
	s := w.owner
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.writable(); err != nil {
		return 0, err
	}
	size := len(p)
	if len(w.tail) > 0 {
		p = append(w.tail, p...)
		w.tail = nil
	}
	for len(p) > 0 {
		// Even a chunk consisting entirely of six-byte JSON escapes fits a frame.
		end := min(maxFrame/8, len(p))
		for end < len(p) && end > 0 && !utf8.RuneStart(p[end]) {
			end--
		}
		if end == 0 {
			s.firstErr = errors.New("command output must be UTF-8")
			return max(0, size-len(p)), s.firstErr
		}
		chunk := p[:end]
		if !utf8.Valid(chunk) {
			for i := 0; i < len(chunk); {
				if !utf8.FullRune(chunk[i:]) && end == len(p) {
					w.tail = append([]byte(nil), chunk[i:]...)
					chunk = chunk[:i]
					break
				}
				r, n := utf8.DecodeRune(chunk[i:])
				if r == utf8.RuneError && n == 1 {
					s.firstErr = errors.New("command output must be UTF-8")
					return max(0, size-len(p)), s.firstErr
				}
				i += n
			}
		}
		if len(chunk) > 0 {
			if err := s.write(Frame{Type: "output", Stream: w.name, Text: string(chunk)}); err != nil {
				return max(0, size-len(p)), err
			}
		}
		p = p[end:]
	}
	return size, nil
}

func (s *stream) item(f Frame) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.writable(); err != nil {
		return err
	}
	if !utf8.ValidString(f.Text) {
		s.firstErr = errors.New("item text must be UTF-8")
		return s.firstErr
	}
	return s.write(f)
}

func (s *stream) setResult(data any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.writable(); err != nil {
		return err
	}
	raw, err := json.Marshal(data)
	if err == nil && len(raw) >= maxFrame {
		err = errors.New("result data exceeds frame limit")
	}
	if err != nil {
		s.firstErr = err
		return err
	}
	s.result = raw
	return nil
}

func (s *stream) finish(err error, logs *log.Logger) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.finished = true
	if s.broken {
		return
	}
	if s.firstErr != nil {
		err = s.firstErr
	}
	if err == nil {
		err = s.ctx.Err()
	}
	if err == nil && (len(s.stdout.tail) > 0 || len(s.stderr.tail) > 0) {
		err = errors.New("truncated UTF-8 in command output")
	}
	if err == nil {
		f := Frame{Type: "result"}
		if s.result != nil {
			f.Data = s.result
			f.hasData = true
		}
		err = s.write(f)
		if err == nil || s.broken {
			return
		}
	}
	f := failure("INTERNAL_ERROR", "Command failed internally", 1)
	var expected *CommandError
	switch {
	case errors.As(err, &expected) && expected != nil && expected.Code != "" && expected.Message != "":
		f = failure(expected.Code, expected.Message, ExitCode(err))
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		f = failure("CANCELLED", "Command cancelled", 1)
	default:
		_ = s.write(f)
		logs.Printf("command failed: %v", err)
		return
	}
	if err = s.write(f); err != nil && !s.broken {
		_ = s.write(failure("INTERNAL_ERROR", "Command failed internally", 1))
		logs.Printf("invalid command error: %v", err)
	}
}

func invoke(ctx context.Context, req Request, s *stream, execute executeFunc) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("command panicked: %v", r)
		}
	}()
	return execute(ctx, req, &s.stdout, &s.stderr)
}
