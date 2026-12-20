package web

import (
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

type liveProbe struct {
	records.HistoryRepository
	reads atomic.Int32
}

func (p *liveProbe) WatchChanges(ctx context.Context, _ func(string)) error {
	<-ctx.Done()
	return ctx.Err()
}

func (p *liveProbe) Audit(_ context.Context, _ iam.Principal, ref records.Ref, q records.HistoryQuery) (records.HistoryPage, error) {
	p.reads.Add(1)
	return records.HistoryPage{NextBefore: q.Before - 1, Items: []records.HistoryItem{{RecordChange: records.RecordChange{Object: ref.Object, ID: ref.ID}}}}, nil
}

func TestAuditFilters(t *testing.T) {
	probe := new(liveProbe)
	router := NewRouter(origin, Providers{Live: probe, Sessions: new(testIAM)})
	const id = "32fa9069-fa38-4c54-8813-107b6a7148da"
	for _, tc := range []struct {
		query  string
		status int
	}{
		{"?object=Note&recordId=" + id + "&before=4294967297&limit=1", 200},
		{"?object=unknown", 400}, {"?recordId=x", 400}, {"?recordId=", 400},
		{"?object=Note&object=Task", 400}, {"?limit=101", 400}, {"?before=0", 400}, {"?offset=1", 400},
		{"?limit=4294967297", 400}, {"?before=9007199254740992", 400},
	} {
		r := httptest.NewRequest("GET", "/admin/audit"+tc.query, nil)
		r.AddCookie(router.cookie(sessionCookie, "signed-in"))
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != tc.status || w.Code == 200 && (!strings.Contains(w.Body.String(), id) ||
			!strings.Contains(w.Body.String(), `"object":"Note"`) || !strings.Contains(w.Body.String(), `"nextBefore":4294967296`)) {
			t.Fatal(tc, w.Code, w.Body)
		}
	}
	if probe.reads.Load() != 1 {
		t.Fatal("malformed audit request reached repository")
	}
}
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
	for _, raw := range []string{
		`{"csrfToken":"other"}`, `{"csrfToken":"session-csrf","after":12}`, `{"csrfToken":"session-csrf","object":"Note","after":-1}`,
		`{"csrfToken":"session-csrf","object":"Note","object":"Order"}`, `{"csrfToken":"session-csrf","id":"oops"}`, `{"csrfToken":"session-csrf","user":"wrong"}`,
		`{"csrfToken":"session-csrf","query":{"fields":["name"]}}`,
		`{"csrfToken":"session-csrf","object":"Note","query":{}}`,
		`{"csrfToken":"session-csrf","object":"Note","query":{"fields":["name"],"limit":201}}`,
		`{"csrfToken":"session-csrf","object":"Note","query":{"fields":["name"],"offset":-1}}`,
		`{"csrfToken":"session-csrf","object":"Note","query":{"fields":[],"cursor":"abc","offset":0}}`,
		`{"csrfToken":"session-csrf","object":"Note","query":{"fields":[],"offset":1.5}}`,
		`{"csrfToken":"session-csrf","object":"Note","query":{"fields":[],"watchContinuation":false}}`,
		`{"csrfToken":"session-csrf","object":"Note","query":{"fields":[],"watchContinuation":true,"offset":5}}`,
		`{"csrfToken":"session-csrf","object":"Note","query":{"fields":[],"watchContinuation":true,"cursor":"abc"}}`,
		`{"csrfToken":"session-csrf","object":"Note","query":{"fields":[],"includeAvatar":null}}`,
		`{"csrfToken":"session-csrf","object":"Note","query":{"fields":[],"countOnly":true}}`,
		`{"csrfToken":"session-csrf","object":"Note","query":{"fields":[],"Filter":{}}}`,
		`{"csrfToken":"session-csrf","object":"Note","after":0,"query":{"fields":[]}}`,
	} {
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

type liveCardProbe struct{ liveProbe }

func (p *liveCardProbe) LiveState(_ context.Context, _ iam.Principal, s records.Subscription, _ string, _ []records.Presence) (records.LiveState, error) {
	state := records.LiveState{Cursor: 7, Page: &records.QueryPage{Items: []records.Row{
		{ID: s.ID, Version: 1, Values: map[string]any{"name": "Fixed"}},
	}}}
	if s.After != nil {
		state.Cursor = *s.After + 1
		state.Relations = []string{"people"}
	}
	return state, nil
}

func TestLiveCardRelationNotification(t *testing.T) {
	router := NewRouter(origin, Providers{Live: new(liveCardProbe), Sessions: new(testIAM)})
	server := httptest.NewServer(router)
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	header := http.Header{"Origin": []string{origin}}
	header.Set("Cookie", router.cookie(sessionCookie, "signed-in").String())
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/live", &websocket.DialOptions{HTTPHeader: header})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	send := func(message string) liveFrame {
		t.Helper()
		if err := c.Write(ctx, websocket.MessageText, []byte(message)); err != nil {
			t.Fatal(err)
		}
		var got liveFrame
		if err := wsjson.Read(ctx, c, &got); err != nil {
			t.Fatal(err)
		}
		return got
	}
	ready := send(`{"csrfToken":"session-csrf","object":"Order","id":"32fa9069-fa38-4c54-8813-107b6a7148da","query":{"fields":["name","people"]}}`)
	if ready.Type != "ready" || ready.Page == nil || len(ready.Relations) != 0 {
		t.Fatal(ready)
	}
	router.live.wake("Contact")
	var got liveFrame
	if err := wsjson.Read(ctx, c, &got); err != nil || got.Type != "update" || got.Page != nil ||
		got.Cursor != 8 || got.Selection != 1 || !slices.Equal(got.Relations, []string{"people"}) {
		t.Fatal("notification without a page delta", got, err)
	}
	got = send(`{"query":{"fields":["people"]}}`)
	if got.Page == nil || got.Selection != 2 || got.Cursor != 9 || !slices.Equal(got.Relations, []string{"people"}) {
		t.Fatal("a concurrent edit must survive reselection", got)
	}
}

func TestLiveWindowPosition(t *testing.T) {
	frame := func(raw string) map[string]any {
		t.Helper()
		m, err := jsonutil.ParseObject([]byte(raw))
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	sub, ok := liveSubscription(frame(`{"csrfToken":"token","object":"Note","query":{"fields":[],"offset":120,"limit":20}}`), "token")
	if !ok || sub.Query.LiveOffset != 120 || sub.Query.Limit != 20 {
		t.Fatal("invalid initial window", sub)
	}
	change, ok := decodeLiveEdit(frame(`{"query":{"fields":["name"],"offset":300}}`), sub)
	if !ok || change.query.LiveOffset != 300 {
		t.Fatal("invalid viewport edit", change)
	}
	sub.ID = records.NewID()
	if _, ok := decodeLiveEdit(frame(`{"query":{"fields":["name"],"offset":300}}`), sub); ok {
		t.Fatal("card accepted a viewport offset")
	}
}

func TestLiveEditsCoalesceWithoutBlockingReader(t *testing.T) {
	c := &liveClient{wake: make(chan struct{}, 1)}
	c.queue(liveEdit{field: new("name")})
	for i := range 120 {
		c.queue(liveEdit{query: &records.Query{LiveOffset: i}})
	}
	c.queue(liveEdit{field: new("")})
	edit := c.take()
	if len(c.wake) != 1 || edit.query == nil || edit.query.LiveOffset != 119 || edit.queries != 120 ||
		edit.field == nil || *edit.field != "" || c.take() != (liveEdit{}) {
		t.Fatal("lost the final viewport, selection number or blur", edit)
	}
}

func TestLiveHubRoutesRecordChanges(t *testing.T) {
	h := newLiveHub(new(liveProbe))
	watch := func(sub records.Subscription) *liveClient {
		c := &liveClient{wake: make(chan struct{}, 1)}
		h.clients[c] = records.Presence{}
		h.publish(c, sub, "")
		return c
	}
	source := watch(records.Subscription{Object: "Order", Query: &records.Query{}, Sources: []string{"Order", "Client"}})
	card := watch(records.Subscription{Object: "Client", ID: "one", Query: &records.Query{}, Sources: []string{}})
	unknown := watch(records.Subscription{Object: "Note", Query: &records.Query{}})
	unrelated := watch(records.Subscription{Object: "Note", Query: &records.Query{}, Sources: []string{"Note"}})
	for range 96 {
		watch(records.Subscription{Object: "Note", Query: &records.Query{}, Sources: []string{"Note"}})
	}
	h.wake("Client")
	h.wake("Client")
	var ready int
	for c := range h.clients {
		ready += len(c.wake)
	}
	if ready != 3 || len(source.wake) != 1 || len(card.wake) != 1 || len(unknown.wake) != 1 {
		t.Fatalf("routed wake-ups: %d/100", ready)
	}
	task := watch(records.Subscription{Object: "Task", ID: "two", Sources: []string{"TaskList"}})
	other := watch(records.Subscription{Object: "Note", ID: "three", Sources: []string{}})
	h.wake("TaskList")
	if len(task.wake) != 1 || len(other.wake) != 0 {
		t.Fatal("a history subscription must follow its visibility sources")
	}
	personal := watch(records.Subscription{Sources: []string{records.SettingsSource}})
	h.wake("Client")
	if len(personal.wake) != 0 {
		t.Fatal("a record hint woke the unrelated personal subscription")
	}
	h.wake(records.SettingsSource)
	if len(personal.wake) != 1 || len(unrelated.wake) != 0 {
		t.Fatal("a settings hint must reach only the personal subscription")
	}
	h.reselect(unrelated)
	h.wake("Client")
	if len(unrelated.wake) != 1 {
		t.Fatal("missed a commit during a column change")
	}
	h.wake("")
	for c := range h.clients {
		if len(c.wake) != 1 {
			t.Fatal("missed global refresh")
		}
	}
}
