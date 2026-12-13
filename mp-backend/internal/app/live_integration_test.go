package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"mpcrm/internal/core/records"
)

type socketEvent struct {
	Type               string
	Cursor             int64
	Changes            []records.RecordChange
	Presence           []records.Presence
	Personal, Comments bool
}

func testLiveUpdates(t *testing.T, admin, creator, peer browserIAMClient, row records.Row) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	const object = "GroupProposal"
	const prefix = "/api/web/records/" + object + "/"
	path := prefix + row.ID
	dial := func(user browserIAMClient, after *int64) *websocket.Conn {
		t.Helper()
		var s struct{ CSRFToken string }
		user.call("GET", "/api/web/iam/session", "", nil, 200, &s)
		conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(user.base, "http")+"/api/web/live", &websocket.DialOptions{
			HTTPHeader: http.Header{"Origin": []string{user.origin}},
			HTTPClient: &http.Client{Jar: user.client.Jar},
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = conn.CloseNow() })
		body := map[string]any{"csrfToken": s.CSRFToken, "object": object, "id": row.ID}
		if after != nil {
			body["after"] = *after
		}
		if err = wsjson.Write(ctx, conn, body); err != nil {
			t.Fatal(err)
		}
		return conn
	}
	receive := func(c *websocket.Conn, want string) socketEvent {
		t.Helper()
		var msg socketEvent
		if err := wsjson.Read(ctx, c, &msg); err != nil || msg.Type != want {
			t.Fatalf("expected %s, got %+v: %v", want, msg, err)
		}
		return msg
	}
	// No messages about the record are sent to a different group.
	stranger := receive(dial(peer, nil), "revoked")
	if len(stranger.Changes) > 0 || len(stranger.Presence) > 0 {
		t.Fatal(stranger)
	}
	watch := dial(creator, nil)
	first := receive(watch, "ready")
	editor := dial(admin, nil)
	receive(editor, "ready")
	if err := wsjson.Write(ctx, editor, map[string]string{"field": "name"}); err != nil {
		t.Fatal(err)
	}
	var who struct{ SubjectID, CSRFToken string }
	admin.call("GET", "/api/web/iam/session", "", nil, 200, &who)
	observed := receive(watch, "update")
	if len(observed.Presence) > 0 && observed.Presence[0].Field == "" {
		observed = receive(watch, "update")
	}
	if len(observed.Presence) != 1 || observed.Presence[0].UserID != who.SubjectID || observed.Presence[0].Field != "name" {
		t.Fatal("missing or incorrect field presence", observed)
	}
	var saved records.Row
	admin.call("PATCH", path, who.CSRFToken, []byte(fmt.Sprintf(`{"version":%d,"values":{"name":"Revised"}}`, row.Version)), 200, &saved)
	var conflict struct {
		Error   string
		Current *records.Row
	}
	admin.call("PATCH", path, who.CSRFToken, []byte(fmt.Sprintf(`{"version":%d,"values":{"name":"stale"}}`, row.Version)), 409, &conflict)
	if conflict.Error != "record_version_conflict" || conflict.Current == nil || conflict.Current.Version != saved.Version || conflict.Current.Values["name"] != "Revised" {
		t.Fatal("missing authorized comparison", conflict)
	}
	var change socketEvent
	for len(change.Changes) == 0 {
		change = receive(watch, "update")
	}
	if len(change.Changes) != 1 || change.Changes[0].ID != row.ID || change.Changes[0].Action != "update" || change.Changes[0].Version != saved.Version || change.Cursor <= first.Cursor {
		t.Fatal(change)
	}
	replay := receive(dial(creator, &first.Cursor), "ready")
	if len(replay.Changes) != 1 || replay.Changes[0].EventID != change.Changes[0].EventID {
		t.Fatal(replay)
	}
	future := change.Cursor + 999
	receive(dial(creator, &future), "resync")
	var history records.HistoryPage
	admin.call("GET", path+"/history?field=name&limit=1", "", nil, 200, &history)
	if len(history.Items) != 1 || history.Items[0].Before["name"] != "Proposal" || history.Items[0].After["name"] != "Revised" || history.Items[0].EventID != change.Changes[0].EventID {
		raw, _ := json.Marshal(history)
		t.Fatalf("unexpected history: %s", raw)
	}
	admin.call("GET", path+"/history?limit=999", "", nil, 400, nil)
	// An access change fences an already established stream.
	admin.call("DELETE", path+fmt.Sprintf("?version=%d", saved.Version), who.CSRFToken, nil, 204, nil)
	for {
		var event socketEvent
		if err := wsjson.Read(ctx, watch, &event); err != nil {
			t.Fatal(err)
		}
		if event.Type == "revoked" {
			break
		}
		if event.Type != "update" || len(event.Changes) != 0 {
			t.Fatal(event)
		}
	}
}
