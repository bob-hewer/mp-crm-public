package web

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type liveSocketTest struct {
	*testing.T
	context.Context
	*websocket.Conn
}

func openLiveSocket(t *testing.T, router *Router) liveSocketTest {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	t.Cleanup(cancel)
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)
	header := http.Header{"Origin": []string{origin}}
	header.Set("Cookie", router.cookie(sessionCookie, "signed-in").String())
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/live", &websocket.DialOptions{HTTPHeader: header})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		conn.CloseNow()
		drain, stop := context.WithTimeout(context.Background(), liveTimeout)
		defer stop()
		if err := router.ShutdownSockets(drain); err != nil {
			t.Error(err)
		}
	})
	return liveSocketTest{t, ctx, conn}
}

func (c liveSocketTest) send(raw string) {
	c.Helper()
	if err := c.Write(c.Context, websocket.MessageText, []byte(raw)); err != nil {
		c.Fatal(err)
	}
}

func (c liveSocketTest) expect(stream, selection int64, kind string) {
	c.Helper()
	var got liveFrame
	if err := wsjson.Read(c.Context, c.Conn, &got); err != nil || got.Stream != stream || got.Type != kind || got.Selection != selection {
		c.Fatal(got, err)
	}
}

func TestLiveMultiplex(t *testing.T) {
	router := NewRouter(origin, Providers{Live: new(liveCardProbe), Sessions: new(testIAM)})
	c := openLiveSocket(t, router)
	c.send(`{"stream":1,"csrfToken":"session-csrf","object":"Order","query":{"fields":["name"]}}`)
	c.expect(1, 1, "ready")
	c.send(`{"stream":3,"csrfToken":"session-csrf","object":"Note","query":{"fields":["name"]}}`)
	c.expect(3, 1, "ready")
	c.send(`{"stream":1,"query":{"fields":["name","people"]}}`)
	c.expect(1, 2, "update")
	c.send(`{"stream":1,"unsubscribe":true}`)
	c.send(`{"stream":3,"query":{"fields":[]}}`)
	c.expect(3, 2, "update")
	c.send(`{"stream":3,"unsubscribe":true}`)
	c.send(`{"stream":4,"csrfToken":"session-csrf"}`)
	c.expect(4, 0, "ready")
	if err := router.ShutdownSockets(c.Context); err != nil {
		t.Fatal(err)
	}
	if _, _, err := c.Read(c.Context); err == nil {
		t.Fatal("shutdown retained a multiplexed socket")
	}
}

func TestLiveStreamProtocol(t *testing.T) {
	for _, raw := range []string{
		`{"stream":0,"csrfToken":"session-csrf"}`, `{"stream":-1,"csrfToken":"session-csrf"}`,
		`{"stream":1.5,"csrfToken":"session-csrf"}`, `{"stream":"2","csrfToken":"session-csrf"}`,
		`{"stream":9007199254740992,"csrfToken":"session-csrf"}`,
		`{"stream":2,"csrfToken":"session-csrf"}`, `{"stream":3,"csrfToken":"other"}`,
		`{"stream":4,"query":{"fields":[]}}`, `{"field":"name"}`, `{"stream":2,"unsubscribe":false}`,
	} {
		t.Run(raw, func(t *testing.T) {
			probe := new(liveProbe)
			c := openLiveSocket(t, NewRouter(origin, Providers{Live: probe, Sessions: new(testIAM)}))
			c.send(`{"stream":2,"csrfToken":"session-csrf"}`)
			c.expect(2, 0, "ready")
			c.send(raw)
			if _, _, err := c.Read(c.Context); websocket.CloseStatus(err) != websocket.StatusPolicyViolation || probe.reads.Load() != 1 {
				t.Fatalf("invalid frame reached a subscription: %v", err)
			}
		})
	}
}

type streamProbe struct {
	liveCardProbe
	started, stopped chan struct{}
}

func (p *streamProbe) LiveState(ctx context.Context, actor iam.Principal, sub records.Subscription, field string, peers []records.Presence) (records.LiveState, error) {
	switch sub.Object {
	case "Slow":
		close(p.started)
		<-ctx.Done()
		close(p.stopped)
		return records.LiveState{}, ctx.Err()
	case "Private":
		return records.LiveState{}, records.ErrForbidden
	case "Invalid":
		return records.LiveState{}, records.ErrInvalid
	}
	return p.liveCardProbe.LiveState(ctx, actor, sub, field, peers)
}

func TestLiveStreamIsolation(t *testing.T) {
	probe := &streamProbe{started: make(chan struct{}), stopped: make(chan struct{})}
	c := openLiveSocket(t, NewRouter(origin, Providers{Live: probe, Sessions: new(testIAM)}))
	c.send(`{"stream":1,"csrfToken":"session-csrf","object":"Slow"}`)
	select {
	case <-probe.started:
	case <-c.Done():
		t.Fatal("missing slow read")
	}
	c.send(`{"stream":2,"csrfToken":"session-csrf","object":"Note","query":{"fields":[]}}`)
	c.expect(2, 1, "ready")
	c.send(`{"stream":3,"csrfToken":"session-csrf","object":"Private"}`)
	c.expect(3, 0, "revoked")
	c.send(`{"stream":4,"csrfToken":"session-csrf","object":"Invalid","query":{"fields":[]}}`)
	c.expect(4, 1, "resync")
	c.send(`{"stream":1,"unsubscribe":true}`)
	select {
	case <-probe.stopped:
	case <-c.Done():
		t.Fatal("unsubscribe kept the query alive")
	}
	c.send(`{"stream":4,"unsubscribe":true}`)
	c.send(`{"stream":2,"query":{"fields":["name"]}}`)
	c.expect(2, 2, "update")
}

func TestLiveTransportDrain(t *testing.T) {
	probe := &streamProbe{started: make(chan struct{}), stopped: make(chan struct{})}
	router := NewRouter(origin, Providers{Live: probe, Sessions: new(testIAM)})
	idle := openLiveSocket(t, router)
	active := openLiveSocket(t, router)
	active.send(`{"stream":1,"csrfToken":"session-csrf","object":"Slow"}`)
	select {
	case <-probe.started:
	case <-active.Done():
		t.Fatal("missing slow read")
	}
	if err := router.ShutdownSockets(active.Context); err != nil {
		t.Fatal(err)
	}
	select {
	case <-probe.stopped:
	default:
		t.Fatal("shutdown completed before the query returned")
	}
	for _, c := range []liveSocketTest{idle, active} {
		if _, _, err := c.Read(c.Context); err == nil {
			t.Fatal("shutdown retained a socket")
		}
	}
}

func TestLiveStreamCapacity(t *testing.T) {
	router := NewRouter(origin, Providers{Live: new(liveCardProbe), Sessions: new(testIAM)})
	c := openLiveSocket(t, router)
	for n := int64(1); n <= maxLiveStreams; n++ {
		c.send(fmt.Sprintf(`{"stream":%d,"csrfToken":"session-csrf","object":"Note","query":{"fields":[]}}`, n))
		c.expect(n, 1, "ready")
	}
	c.send(`{"stream":9007199254740991,"csrfToken":"session-csrf"}`)
	c.expect(records.MaxSafeInteger, 0, "unavailable")
	c.send(`{"stream":1,"query":{"fields":["name"]}}`)
	c.expect(1, 2, "update")
	peer := openLiveSocket(t, router)
	peer.send(`{"stream":1,"csrfToken":"session-csrf"}`)
	peer.expect(1, 0, "ready")
}

type liveWatchProbe struct {
	testIAM
	watching atomic.Int32
	revoke   chan struct{}
}

func (p *liveWatchProbe) WatchSession(ctx context.Context, token string) error {
	p.watching.Add(1)
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-p.revoke:
		return iam.ErrInvalidCredential
	}
}

func TestLiveStreamSessionRevocation(t *testing.T) {
	sessions := &liveWatchProbe{revoke: make(chan struct{})}
	c := openLiveSocket(t, NewRouter(origin, Providers{Live: new(liveProbe), Sessions: sessions}))
	for n := int64(1); n <= 2; n++ {
		c.send(fmt.Sprintf(`{"stream":%d,"csrfToken":"session-csrf"}`, n))
		c.expect(n, 0, "ready")
	}
	close(sessions.revoke)
	seen := map[int64]bool{}
	for range 2 {
		var frame liveFrame
		if err := wsjson.Read(c.Context, c.Conn, &frame); err != nil || frame.Type != "revoked" {
			t.Fatal(frame, err)
		}
		seen[frame.Stream] = true
	}
	if _, _, err := c.Read(c.Context); err == nil || !seen[1] || !seen[2] || sessions.watching.Load() != 1 {
		t.Fatalf("revoked streams %v, watchers %d, close error %v", seen, sessions.watching.Load(), err)
	}
}

type streamTimerProbe struct {
	liveProbe
	refresh []bool
	fields  []string
}

func (p *streamTimerProbe) LiveState(_ context.Context, _ iam.Principal, sub records.Subscription, field string, _ []records.Presence) (records.LiveState, error) {
	p.refresh = append(p.refresh, sub.Refresh)
	p.fields = append(p.fields, field)
	return records.LiveState{Page: &records.QueryPage{}, UsesClock: sub.Object == "Clock"}, nil
}

func TestLiveStreamTimers(t *testing.T) {
	for _, object := range []string{"Static", "Clock", "Editing"} {
		t.Run(object, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				probe := new(streamTimerProbe)
				router := NewRouter(origin, Providers{Live: probe, Sessions: new(testIAM)})
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				c := &liveClient{user: "account", wake: make(chan struct{}, 1)}
				sub := records.Subscription{Object: object, ID: records.NewID(), Query: &records.Query{Fields: []string{"name"}}}
				go router.follow(ctx, c, "signed-in", sub, func(liveFrame) error { return nil })
				synctest.Wait()
				switch object {
				case "Static":
					time.Sleep(2 * liveInterval)
					synctest.Wait()
					if len(probe.refresh) != 1 {
						t.Fatalf("idle subscription reread: %v", probe.refresh)
					}
				case "Clock":
					time.Sleep(liveInterval + time.Second)
					synctest.Wait()
					if len(probe.refresh) != 2 || !probe.refresh[1] {
						t.Fatalf("clock-dependent projection: %v", probe.refresh)
					}
				case "Editing":
					c.queue(liveEdit{field: new("name")})
					time.Sleep(presenceLifetime + time.Second)
					synctest.Wait()
					if len(probe.fields) != 3 || probe.fields[1] != "name" || probe.fields[2] != "" {
						t.Fatalf("presence expiry: %q", probe.fields)
					}
				}
			})
		})
	}
}

func TestLivePresenceBound(t *testing.T) {
	h := newLiveHub(new(liveProbe))
	sub := records.Subscription{Object: "Order", ID: records.NewID()}
	for range 270 {
		c := &liveClient{user: records.NewID(), wake: make(chan struct{}, 1)}
		if !h.join(c) {
			t.Fatal("hub rejected a connection above the peer display limit")
		}
		defer h.leave(c)
		h.publish(c, sub, "")
	}
	if n := len(h.peers(&liveClient{}, sub)); n != 256 {
		t.Fatalf("presence snapshot size: %d", n)
	}
}
