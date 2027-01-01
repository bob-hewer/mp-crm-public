package web

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/coder/websocket"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// Bound query state and simultaneous reads per connection, including
// subscriptions still winding down after cancellation.
const maxLiveStreams = 32

type liveStream struct {
	client  *liveClient
	initial records.Subscription
}

type liveTransport struct {
	conn    *websocket.Conn
	cancel  context.CancelFunc
	workers sync.WaitGroup
	write   sync.Mutex
	mu      sync.Mutex
	streams map[int64]liveStream
	last    int64 // owned by the reader; zero denotes the legacy protocol
}

// Track the physical connection even before the first subscription and
// between subscriptions. Its workers must finish before database shutdown.
func (h *liveHub) attach(s *liveTransport) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return false
	}
	h.sockets[s] = struct{}{}
	h.wg.Add(1)
	return true
}

func (h *liveHub) detach(s *liveTransport) {
	h.mu.Lock()
	delete(h.sockets, s)
	h.mu.Unlock()
	h.wg.Done()
}

func (s *liveTransport) serve(ctx context.Context, rt *Router, token string, session iam.Session) {
	defer func() {
		s.cancel()
		s.workers.Wait()
	}()
	// A query may contain the ordinary 64 KiB continuation plus its fields.
	s.conn.SetReadLimit(128 << 10)
	first, end := context.WithTimeout(ctx, liveTimeout)
	frame, err := liveRead(first, s.conn)
	end()
	if err != nil || !s.dispatch(ctx, rt, token, session, frame, true) {
		_ = s.conn.Close(websocket.StatusPolicyViolation, "invalid subscription")
		return
	}
	s.workers.Go(func() { s.ping(ctx) })
	s.workers.Go(func() {
		rt.watchLiveSession(ctx, token, func(revoked bool) {
			if revoked {
				s.revoke(ctx)
			} else {
				s.cancel()
			}
		})
	})
	for {
		frame, err := liveRead(ctx, s.conn)
		if err != nil {
			return
		}
		if !s.dispatch(ctx, rt, token, session, frame, false) {
			_ = s.conn.Close(websocket.StatusPolicyViolation, "invalid subscription")
			return
		}
	}
}

func (s *liveTransport) ping(ctx context.Context) {
	ticker := time.NewTicker(liveInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			check, cancel := context.WithTimeout(ctx, liveTimeout)
			err := s.conn.Ping(check)
			cancel()
			if err != nil {
				s.cancel()
				return
			}
		}
	}
}

func (s *liveTransport) revoke(ctx context.Context) {
	s.write.Lock()
	defer s.write.Unlock()
	defer s.cancel()
	s.mu.Lock()
	var ids []int64
	for id := range s.streams {
		ids = append(ids, id)
	}
	s.mu.Unlock()
	timeout, cancel := context.WithTimeout(ctx, liveTimeout)
	defer cancel()
	for _, id := range ids {
		if liveSend(timeout, s.conn, liveFrame{Stream: id, Type: "revoked"}) != nil {
			break
		}
	}
}

// The first frame selects a protocol for the lifetime of this connection.
// Stream numbers never repeat, so in-flight edits for retired IDs are harmless.
func (s *liveTransport) dispatch(ctx context.Context, rt *Router, token string, session iam.Session, frame map[string]any, first bool) bool {
	var id int64
	raw, multiplex := frame["stream"]
	if !first && multiplex != (s.last > 0) {
		return false
	}
	if multiplex {
		number, ok := raw.(json.Number)
		if !ok {
			return false
		}
		n, err := number.Int64()
		if err != nil || n <= 0 || n > records.MaxSafeInteger {
			return false
		}
		id = n
		delete(frame, "stream")
	}
	if _, subscribe := frame["csrfToken"]; first || subscribe {
		if !first && id <= s.last {
			return false
		}
		sub, ok := liveSubscription(frame, session.CSRFToken)
		if !ok {
			return false
		}
		s.last = id
		s.start(ctx, rt, token, session.Principal.SubjectID, id, sub)
		return true
	}
	if id > s.last {
		return false
	}
	s.mu.Lock()
	stream, active := s.streams[id]
	s.mu.Unlock()
	if !active {
		return true
	}
	if multiplex && len(frame) == 1 && frame["unsubscribe"] == true {
		stream.client.stop()
		return true
	}
	edit, ok := decodeLiveEdit(frame, stream.initial)
	if ok {
		stream.client.queue(edit)
	}
	return ok
}

func (s *liveTransport) start(ctx context.Context, rt *Router, token, user string, id int64, sub records.Subscription) {
	s.mu.Lock()
	if len(s.streams) >= maxLiveStreams {
		s.mu.Unlock()
		_ = s.send(ctx, ctx, id, liveFrame{Type: "unavailable"})
		return
	}
	child, stop := context.WithCancel(ctx)
	c := &liveClient{user: user, stop: stop, wake: make(chan struct{}, 1)}
	s.streams[id] = liveStream{client: c, initial: sub}
	s.mu.Unlock()
	s.workers.Go(func() {
		defer func() {
			stop()
			s.mu.Lock()
			delete(s.streams, id)
			s.mu.Unlock()
			if id == 0 {
				s.cancel()
			}
		}()
		if child.Err() != nil || !rt.live.join(c) {
			return
		}
		defer rt.live.leave(c)
		rt.follow(child, c, token, sub, func(frame liveFrame) error {
			return s.send(ctx, child, id, frame)
		})
	})
}

// A canceled write closes the entire WebSocket. Once a frame has started,
// only the physical connection or its write deadline may interrupt it.
func (s *liveTransport) send(ctx, child context.Context, id int64, frame liveFrame) error {
	s.write.Lock()
	defer s.write.Unlock()
	if err := child.Err(); err != nil {
		return err
	}
	frame.Stream = id
	err := liveSend(ctx, s.conn, frame)
	if err != nil {
		s.cancel()
	}
	return err
}
