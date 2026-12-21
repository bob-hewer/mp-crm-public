package web

import (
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
	"mpcrm/internal/api/recordhttp"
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
	editMu  sync.Mutex
	pending liveEdit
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
func (h *liveHub) wake(source string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.clients {
		sub := c.sub
		if source == records.SettingsSource && sub.Object != "" {
			continue
		}
		// New subscriptions, private formula dependencies and global
		// invalidations require an authorized reread without narrowing.
		if source != "" && source != sub.Object &&
			sub.Sources != nil && !slices.Contains(sub.Sources, source) {
			continue
		}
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
				_ = h.repo.WatchChanges(ctx, h.wake)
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

// Do not miss a commit between the new snapshot and publication of its
// dependency set. The previous projection may not include the new source.
func (h *liveHub) reselect(c *liveClient) {
	h.mu.Lock()
	defer h.mu.Unlock()
	c.sub.Sources = nil
}

func (h *liveHub) publish(c *liveClient, sub records.Subscription, editing string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	c.sub = sub
	if sub.ID == "" {
		return
	}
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

type liveEdit struct {
	field   *string
	query   *records.Query
	queries int64
}

// Keep reading the socket even during a slow query or ping. A single
// pending viewport and focus are sufficient, including an explicit blur.
func (c *liveClient) queue(edit liveEdit) {
	c.editMu.Lock()
	if edit.field != nil {
		c.pending.field = edit.field
	}
	if edit.query != nil {
		c.pending.query = edit.query
		c.pending.queries++
	}
	c.editMu.Unlock()
	c.signal()
}

func (c *liveClient) take() liveEdit {
	c.editMu.Lock()
	defer c.editMu.Unlock()
	edit := c.pending
	c.pending = liveEdit{}
	return edit
}

type liveFrame struct {
	Settings  []string               `json:"settings,omitempty"`
	Type      string                 `json:"type"`
	Cursor    int64                  `json:"cursor"`
	Changes   []records.RecordChange `json:"changes,omitempty"`
	Relations []string               `json:"relations,omitempty"`
	Page      *livePageDelta         `json:"page,omitempty"`
	Selection int64                  `json:"selection,omitempty"`
	Presence  []records.Presence     `json:"presence"`
	Comments  bool                   `json:"comments,omitempty"`
	Personal  bool                   `json:"personal,omitempty"`
}

func liveRead(ctx context.Context, conn *websocket.Conn) (map[string]any, error) {
	kind, data, err := conn.Read(ctx)
	if err != nil {
		return nil, err
	}
	if kind != websocket.MessageText {
		return nil, records.ErrInvalid
	}
	frame, err := jsonutil.ParseObject(data)
	if _, query := frame["query"]; !query && len(data) > 4096 {
		return nil, records.ErrInvalid
	}
	return frame, err
}

func liveSubscription(frame map[string]any, csrf string) (records.Subscription, bool) {
	var sub records.Subscription
	token, ok := frame["csrfToken"].(string)
	if !ok || subtle.ConstantTimeCompare([]byte(token), []byte(csrf)) != 1 {
		return sub, false
	}
	for k, value := range frame {
		switch k {
		case "csrfToken":
			continue
		case "object":
			sub.Object, ok = value.(string)
		case "id":
			sub.ID, ok = value.(string)
		case "after":
			number, valid := value.(json.Number)
			n, err := number.Int64()
			sub.After, ok = &n, valid && err == nil
		case "query":
			sub.Query, ok = liveQuery(value)
		default:
			return sub, false
		}
		if !ok {
			return sub, false
		}
	}
	return sub, sub.Valid() && (sub.Query == nil || sub.After == nil)
}

func liveQuery(value any) (*records.Query, bool) {
	raw, ok := value.(map[string]any)
	if !ok {
		return nil, false
	}
	var offset int64
	if v, present := raw["offset"]; present {
		number, ok := v.(json.Number)
		n, err := number.Int64()
		if !ok || err != nil || n < 0 || n > 1<<31-1 {
			return nil, false
		}
		if _, cursor := raw["cursor"]; cursor {
			return nil, false
		}
		offset = n
		delete(raw, "offset")
	}
	watch, list := raw["watchContinuation"]
	if list {
		if watch != true {
			return nil, false
		}
		delete(raw, "watchContinuation")
	}
	query, err := recordhttp.DecodeRecordQuery(raw)
	query.LiveList = list
	query.LiveOffset = int(offset)
	return &query, err == nil
}

func decodeLiveEdit(frame map[string]any, sub records.Subscription) (liveEdit, bool) {
	if len(frame) != 1 {
		return liveEdit{}, false
	}
	if field, ok := frame["field"].(string); ok && sub.ID != "" {
		return liveEdit{field: &field}, true
	}
	if sub.Query != nil {
		q, ok := liveQuery(frame["query"])
		sub.Query = q
		return liveEdit{query: q}, ok && sub.Valid()
	}
	return liveEdit{}, false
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
	// A query may contain the ordinary 64 KiB continuation plus its fields.
	conn.SetReadLimit(128 << 10)
	first, end := context.WithTimeout(ctx, liveTimeout)
	frame, err := liveRead(first, conn)
	end()
	sub, valid := liveSubscription(frame, session.CSRFToken)
	if err != nil || !valid {
		_ = conn.Close(websocket.StatusPolicyViolation, "invalid subscription")
		return
	}
	readerDone := make(chan struct{})
	defer func() { cancel(); <-readerDone }()
	go func() {
		defer close(readerDone)
		defer cancel()
		for {
			frame, err := liveRead(ctx, conn)
			change, ok := decodeLiveEdit(frame, sub)
			if err != nil || !ok {
				return
			}
			client.queue(change)
		}
	}()
	rt.follow(ctx, conn, client, token, sub)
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
	for attempt := 0; ; attempt++ {
		sess, err := inspect(check, token)
		if err != nil {
			return records.LiveState{}, err
		}
		if sess.Principal.SubjectID != c.user || sess.Principal.KeyID != "" {
			return records.LiveState{}, iam.ErrInvalidCredential
		}
		state, err := rt.live.repo.LiveState(check, sess.Principal, sub, field, rt.live.peers(c, sub))
		if !errors.Is(err, records.ErrUnavailable) || attempt == 3 {
			return state, err
		}
		// A publication's COMMIT can wake the listener just before the new
		// in-memory catalog is installed. Never fall back to the old grants.
		select {
		case <-check.Done():
			return records.LiveState{}, check.Err()
		case <-time.After((50 * time.Millisecond) << attempt):
		}
	}
}
func (rt *Router) follow(ctx context.Context, conn *websocket.Conn, c *liveClient, token string, sub records.Subscription) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	var prev *records.LiveState
	var editing string
	var page livePageState
	var usesClock bool
	var reselect bool
	var selection int64
	if sub.Query != nil {
		selection = 1
	}
	for {
		if !time.Now().Before(c.expires) {
			editing = ""
		}
		state, err := rt.checkedState(ctx, c, token, sub, editing)
		if err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) || errors.Is(err, iam.ErrInvalidCredential) {
				_ = liveSend(ctx, conn, liveFrame{Type: "revoked"})
			} else if sub.Query != nil && (errors.Is(err, records.ErrInvalid) || errors.Is(err, records.ErrQueryTooLarge)) {
				_ = liveSend(ctx, conn, liveFrame{Type: "resync", Selection: selection})
			} else {
				_ = liveSend(ctx, conn, liveFrame{Type: "unavailable"})
			}
			return
		}
		sub.Sources = state.Sources
		rt.live.publish(c, sub, editing)
		frame := liveFrame{Type: "update", Cursor: state.Cursor, Changes: state.Changes, Presence: state.Peers, Selection: selection}
		if prev == nil {
			frame.Type = "ready"
			frame.Personal = true
			frame.Comments = sub.ID != ""
		} else {
			frame.Comments = prev.Comment != state.Comment
			frame.Personal = prev.Personal != state.Personal
			if prev.Settings.Theme != state.Settings.Theme {
				frame.Settings = append(frame.Settings, "theme")
			}
			if prev.Settings.Workspace != state.Settings.Workspace {
				frame.Settings = append(frame.Settings, "workspace")
			}
			if prev.Settings.Layout != state.Settings.Layout {
				frame.Settings = append(frame.Settings, "layout")
			}
			if prev.Settings.Views != state.Settings.Views {
				frame.Settings = append(frame.Settings, "views")
			}
			if prev.Settings.Tags != state.Settings.Tags {
				frame.Settings = append(frame.Settings, "tags")
			}
			if prev.Settings.Profile != state.Settings.Profile {
				frame.Settings = append(frame.Settings, "profile")
			}
		}
		if state.Resync || prev != nil && (prev.ACL != state.ACL || prev.Revision != state.Revision) {
			frame.Type = "resync"
			frame.Personal = true
			frame.Comments = sub.ID != ""
			frame.Changes = nil
		} else if state.Page != nil {
			usesClock = state.UsesClock
			if reselect {
				frame.Page, err = page.reselect(*state.Page)
			} else {
				frame.Page, err = page.update(*state.Page)
				// The reader rechecked the selection. Later pages can change
				// without changing this window. Send no off-page identities.
				if err == nil && frame.Page == nil && sub.Query != nil && sub.Query.LiveList && page.nextCursor != "" {
					frame.Page = &livePageDelta{Items: []json.RawMessage{}, NextCursor: page.nextCursor, Total: state.Page.Total}
				}
			}
			if err != nil {
				_ = liveSend(ctx, conn, liveFrame{Type: "unavailable"})
				return
			}
		}
		if frame.Type == "update" {
			// An ACL resync already replaces every task query. In particular,
			// losing the module must not produce a task activity hint.
			if prev.Settings.Tasks != state.Settings.Tasks {
				frame.Settings = append(frame.Settings, "tasks")
			}
			if prev.Settings.TaskLists != state.Settings.TaskLists {
				frame.Settings = append(frame.Settings, "taskLists")
			}
			if sub.ID != "" && sub.Query != nil {
				frame.Relations = state.Relations
			}
		}
		if frame.Type != "update" || frame.Page != nil || len(frame.Relations) > 0 || len(frame.Changes) > 0 || len(frame.Settings) > 0 || frame.Comments || frame.Personal || !slices.Equal(prev.Peers, state.Peers) {
			if err = liveSend(ctx, conn, frame); err != nil {
				return
			}
			if frame.Type == "resync" && sub.Query != nil {
				return // rebind to current schema and permissions with a fresh snapshot
			}
		}
		state.Page, state.Changes, state.Relations = nil, nil, nil
		prev = &state
		if sub.Object != "" {
			sub.After = &state.Cursor
			sub.Window = state.Window
			sub.Refresh = false
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			sub.Refresh = usesClock
			ping, cancel := context.WithTimeout(ctx, liveTimeout)
			err = conn.Ping(ping)
			cancel()
			if err != nil {
				return
			}
		case <-c.wake:
		}
		// Coalesce bursts and bound the read rate per connected tab.
		select {
		case <-ctx.Done():
			return
		case <-time.After(60 * time.Millisecond):
		}
		select {
		case <-c.wake: // the next read includes all commits up to this point
		default:
		}
		edit := c.take()
		reselect = edit.query != nil
		if reselect {
			switch edit.query.Cursor {
			case "":
				sub.CursorProjection = nil
			case sub.Query.Cursor:
				if sub.CursorProjection == nil {
					sub.CursorProjection = sub.Query
				}
			case page.nextCursor:
				sub.CursorProjection = sub.Query
			default:
				sub.CursorProjection = nil
			}
			rt.live.reselect(c)
			sub.Query, sub.Sources = edit.query, nil
			if sub.ID != "" {
				// Reproject the card but keep the journal boundary for member
				// edits that raced the new field selection.
				sub.Refresh = true
			} else {
				sub.After = nil
			}
			selection += edit.queries
		}
		if edit.field != nil {
			editing = *edit.field
			c.expires = time.Now().Add(presenceLifetime)
		}
	}
}
