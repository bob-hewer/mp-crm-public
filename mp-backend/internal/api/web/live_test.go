package web

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type liveProbe struct {
	records.HistoryRepository
	reads atomic.Int32
}

func (p *liveProbe) WatchChanges(ctx context.Context, _ func()) error { <-ctx.Done(); return ctx.Err() }
func (p *liveProbe) LiveState(_ context.Context, _ iam.Principal, s records.Subscription, _ string, _ []records.Presence) (records.LiveState, error) {
	p.reads.Add(1)
	return records.LiveState{Cursor: 7}, nil
}

func TestLiveBoundaryAndShutdown(t *testing.T) {
	probe := new(liveProbe)
	router := NewRouter(origin, Providers{Live: probe, Sessions: new(testIAM)})
	server := httptest.NewServer(router)
	defer server.Close()
	addr := "ws" + strings.TrimPrefix(server.URL, "http") + "/live"
	options := func(source string) *websocket.DialOptions {
		h := http.Header{"Origin": []string{source}}
		h.Set("Cookie", router.cookie(sessionCookie, "signed-in").String())
		return &websocket.DialOptions{HTTPHeader: h}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	for _, tc := range []struct {
		source, suffix string
		status         int
	}{{"", "", 403}, {"https://other.invalid", "", 403}, {origin, "?key=test", 403}} {
		if conn, resp, e := websocket.Dial(ctx, addr+tc.suffix, options(tc.source)); e == nil || resp == nil || resp.StatusCode != tc.status {
			if conn != nil {
				conn.CloseNow()
			}
			t.Fatal(tc, resp, e)
		}
	}
	for _, raw := range []string{`{"csrfToken":"other"}`, `{"csrfToken":"session-csrf","after":12}`, `{"csrfToken":"session-csrf","object":"Note","after":-1}`, `{"csrfToken":"session-csrf","object":"Note","object":"Order"}`, `{"csrfToken":"session-csrf","id":"oops"}`, `{"csrfToken":"session-csrf","user":"wrong"}`} {
		c, _, e := websocket.Dial(ctx, addr, options(origin))
		if e != nil {
			t.Fatal(e)
		}
		if e = c.Write(ctx, websocket.MessageText, []byte(raw)); e != nil {
			t.Fatal(e)
		}
		_, _, e = c.Read(ctx)
		if websocket.CloseStatus(e) != websocket.StatusPolicyViolation {
			t.Fatal(e)
		}
		c.CloseNow()
	}
	if probe.reads.Load() != 0 {
		t.Fatal("unverified client reached repository")
	}
	c, _, e := websocket.Dial(ctx, addr, options(origin))
	if e != nil {
		t.Fatal(e)
	}
	defer c.CloseNow()
	if e = wsjson.Write(ctx, c, map[string]string{"object": "Note", "csrfToken": "session-csrf"}); e != nil {
		t.Fatal(e)
	}
	var initial liveFrame
	if e = wsjson.Read(ctx, c, &initial); e != nil || initial.Type != "ready" || initial.Cursor != 7 {
		t.Fatal(initial, e)
	}
	if err := router.ShutdownSockets(ctx); err != nil {
		t.Fatal(err)
	}
	if _, _, e = c.Read(ctx); e == nil {
		t.Fatal("shutdown retained a socket")
	}
}
