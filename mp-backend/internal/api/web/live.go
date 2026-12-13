package web

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

const liveTimeout = 5 * time.Second
const presenceLifetime = 45 * time.Second

// One LISTEN connection per active router. A full wake channel already
// promises a fresh database read, so slow readers cannot accumulate messages.
type liveHub struct {
	repo    LiveRepository
	mu      sync.Mutex
	clients map[*liveClient]records.Presence
	stop    context.CancelFunc
	wg      sync.WaitGroup
	closed  bool
}
type liveClient struct {
	user    string
	sub     records.Subscription
	stop    context.CancelFunc
	wake    chan struct{}
	expires time.Time
}

func newLiveHub(repo LiveRepository) *liveHub {
	if repo == nil {
		return nil
	}
	return &liveHub{repo: repo, clients: make(map[*liveClient]records.Presence)}
}
func (c *liveClient) signal() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}
func (h *liveHub) wakeAll() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.clients {
		c.signal()
	}
}
func (h *liveHub) join(c *liveClient) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed || len(h.clients) >= 256 {
		return false
	}
	n := 0
	for client := range h.clients {
		if client.user == c.user {
			n++
		}
	}
	if n >= 8 {
		return false
	}
	if len(h.clients) == 0 {
		ctx, stop := context.WithCancel(context.Background())
		h.stop = stop
		h.wg.Go(func() {
			for ctx.Err() == nil {
				_ = h.repo.WatchChanges(ctx, h.wakeAll)
				select {
				case <-ctx.Done():
					return
				case <-time.After(time.Second):
				}
			}
		})
	}
	h.wg.Add(1)
	h.clients[c] = records.Presence{}
	return true
}
func (h *liveHub) leave(c *liveClient) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.clients, c)
	if len(h.clients) == 0 {
		h.stop()
	} else {
		h.broadcastPresence(c)
	}
	h.wg.Done()
}
func (h *liveHub) broadcastPresence(c *liveClient) {
	if c.sub.ID == "" {
		return
	}
	for other := range h.clients {
		if other != c && other.sub.ID == c.sub.ID && other.sub.Object == c.sub.Object {
			other.signal()
		}
	}
}

func (h *liveHub) publish(c *liveClient, sub records.Subscription, editing string) {
	if sub.ID == "" {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	c.sub = sub
	next := records.Presence{UserID: c.user, Field: editing}
	if next != h.clients[c] {
		h.clients[c] = next
		h.broadcastPresence(c)
	}
}
func (h *liveHub) peers(c *liveClient, sub records.Subscription) []records.Presence {
	if sub.ID == "" {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	var peers []records.Presence
	for other, item := range h.clients {
		if other.user != c.user && other.sub.ID == sub.ID && other.sub.Object == sub.Object {
			peers = append(peers, item)
		}
	}
	return peers
}

// ShutdownSockets is invoked before the application releases session and
// database clients. HTTP shutdown alone cannot drain upgraded connections.
func (rt *Router) ShutdownSockets(ctx context.Context) error {
	h := rt.live
	if h == nil {
		return nil
	}
	h.mu.Lock()
	h.closed = true
	for c := range h.clients {
		c.stop()
	}
	h.mu.Unlock()
	done := make(chan struct{})
	go func() { h.wg.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

type initialWatch struct {
	records.Subscription
	CSRFToken string `json:"csrfToken"`
}
type focusChange struct {
	Field *string `json:"field"`
}
type liveFrame struct {
	Type     string                 `json:"type"`
	Cursor   int64                  `json:"cursor"`
	Changes  []records.RecordChange `json:"changes,omitempty"`
	Presence []records.Presence     `json:"presence"`
	Comments bool                   `json:"comments,omitempty"`
	Personal bool                   `json:"personal,omitempty"`
}

func liveRead(ctx context.Context, conn *websocket.Conn, value any) error {
	kind, data, err := conn.Read(ctx)
	if err != nil {
		return err
	}
	if kind != websocket.MessageText {
		return records.ErrInvalid
	}
	if _, err = jsonutil.ParseObject(data); err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	return dec.Decode(value)
}
func liveSend(ctx context.Context, conn *websocket.Conn, frame liveFrame) error {
	timeout, cancel := context.WithTimeout(ctx, liveTimeout)
	defer cancel()
	if frame.Presence == nil {
		frame.Presence = []records.Presence{}
	}
	return wsjson.Write(timeout, conn, frame)
}

func (rt *Router) liveSocket(w http.ResponseWriter, r *http.Request) {
	if rt.live == nil {
		reject(w, 503, "records_unavailable")
		return
	}
	if rt.origin == "" || single(r.Header, "Origin") != rt.origin || r.URL.RawQuery != "" {
		reject(w, 403, "untrusted_origin")
		return
	}
	token, session, err := rt.lookupSession(r)
	if err != nil {
		iamError(w, err)
		return
	}
	// An upgrade transfers the connection to the websocket library. Lifetime
	// is now bounded by router shutdown, session checks and peer disconnect.
	ctx, cancel := context.WithCancel(context.WithoutCancel(r.Context()))
	defer cancel()
	client := &liveClient{user: session.Principal.SubjectID, stop: cancel, wake: make(chan struct{}, 1)}
	if !rt.live.join(client) {
		reject(w, 429, "live_limit")
		return
	}
	defer rt.live.leave(client)
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{OriginPatterns: []string{rt.origin}})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(4096)
	var req initialWatch
	first, end := context.WithTimeout(ctx, liveTimeout)
	err = liveRead(first, conn, &req)
	end()
	if err != nil || !req.Valid() || subtle.ConstantTimeCompare([]byte(req.CSRFToken), []byte(session.CSRFToken)) != 1 {
		_ = conn.Close(websocket.StatusPolicyViolation, "invalid subscription")
		return
	}
	edits := make(chan string, 1)
	readerDone := make(chan struct{})
	defer func() { cancel(); <-readerDone }()
	go func() {
		defer close(readerDone)
		defer cancel()
		for {
			var change focusChange
			if err := liveRead(ctx, conn, &change); err != nil || change.Field == nil || req.ID == "" {
				return
			}
			select {
			case edits <- *change.Field:
			case <-ctx.Done():
				return
			}
		}
	}()
	rt.follow(ctx, conn, client, token, req.Subscription, edits)
}

type passiveSession interface {
	CheckSession(context.Context, string) (iam.Session, error)
}

func (rt *Router) checkedState(ctx context.Context, c *liveClient, token string, sub records.Subscription, field string) (records.LiveState, error) {
	check, cancel := context.WithTimeout(ctx, liveTimeout)
	defer cancel()
	inspect := rt.sessions.AuthenticateSession
	if passive, ok := rt.sessions.(passiveSession); ok {
		inspect = passive.CheckSession
	}
	sess, err := inspect(check, token)
	if err != nil {
		return records.LiveState{}, err
	}
	if sess.Principal.SubjectID != c.user || sess.Principal.KeyID != "" {
		return records.LiveState{}, iam.ErrInvalidCredential
	}
	return rt.live.repo.LiveState(check, sess.Principal, sub, field, rt.live.peers(c, sub))
}
func (rt *Router) follow(ctx context.Context, conn *websocket.Conn, c *liveClient, token string, sub records.Subscription, edits <-chan string) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	var prev *records.LiveState
	var editing string
	for {
		if !time.Now().Before(c.expires) {
			editing = ""
		}
		state, err := rt.checkedState(ctx, c, token, sub, editing)
		if err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) || errors.Is(err, iam.ErrInvalidCredential) {
				_ = liveSend(ctx, conn, liveFrame{Type: "revoked"})
			} else {
				_ = liveSend(ctx, conn, liveFrame{Type: "unavailable"})
			}
			return
		}
		rt.live.publish(c, sub, editing)
		frame := liveFrame{Type: "update", Cursor: state.Cursor, Changes: state.Changes, Presence: state.Peers}
		if prev == nil {
			frame.Type = "ready"
			frame.Personal = true
			frame.Comments = sub.ID != ""
		} else {
			frame.Comments = prev.Comment != state.Comment
			frame.Personal = prev.Personal != state.Personal
		}
		if state.Resync || prev != nil && (prev.ACL != state.ACL || prev.Revision != state.Revision) {
			frame.Type = "resync"
			frame.Personal = true
			frame.Comments = sub.ID != ""
			frame.Changes = nil
		}
		if frame.Type != "update" || len(frame.Changes) > 0 || frame.Comments || frame.Personal || !slices.Equal(prev.Peers, state.Peers) {
			if err = liveSend(ctx, conn, frame); err != nil {
				return
			}
		}
		prev = &state
		if sub.Object != "" {
			sub.After = &state.Cursor
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			ping, cancel := context.WithTimeout(ctx, liveTimeout)
			err = conn.Ping(ping)
			cancel()
			if err != nil {
				return
			}
		case editing = <-edits:
			c.expires = time.Now().Add(presenceLifetime)
		case <-c.wake:
		}
		// Coalesce bursts and bound the read rate per connected tab.
		select {
		case <-ctx.Done():
			return
		case <-time.After(60 * time.Millisecond):
		}
	}
}
