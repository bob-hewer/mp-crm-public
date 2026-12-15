package app

import (
	"context"
	"io"
	"sync"
	"time"
)

// The foreground log destination can be a pipe with a stalled reader. Limit
// queued diagnostics to 64 records and keep that writer off the lifecycle
// and HTTP goroutines. Command output has its own reliable request stream.
type logSink struct {
	mu      sync.Mutex
	records chan []byte
	done    chan struct{}
	abandon chan struct{}
	closed  bool
}

func newLogSink(w io.Writer) *logSink {
	s := &logSink{records: make(chan []byte, 64), done: make(chan struct{}), abandon: make(chan struct{})}
	go func() {
		defer close(s.done)
		for record := range s.records {
			select {
			case <-s.abandon:
				return
			default:
			}
			_, _ = w.Write(record)
		}
	}()
	return s
}

func (s *logSink) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.closed && len(s.records) < cap(s.records) {
		n := min(len(p), 16<<10)
		s.records <- append([]byte(nil), p[:n]...)
	}
	return len(p), nil
}

func (s *logSink) close(ctx context.Context) {
	s.mu.Lock()
	s.closed = true
	close(s.records)
	s.mu.Unlock()
	// Let a healthy writer flush the final process message. An arbitrary
	// io.Writer has no cancellation method and may stay blocked on its last Write.
	select {
	case <-s.done:
		return
	case <-ctx.Done():
	case <-time.After(50 * time.Millisecond):
	}
	close(s.abandon)
}
