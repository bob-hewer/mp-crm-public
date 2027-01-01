package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

type socketEvent struct {
	Stream    int64
	Type      string
	Cursor    int64
	Selection int64
	Changes   []records.RecordChange
	Relations []string
	Page      *struct {
		Items  []records.Row
		Extend []records.Row
		Order  *[]string
	}
	Presence           []records.Presence
	Personal, Comments bool
	Settings           []string
}

func dialRecordSocket(ctx context.Context, t *testing.T, web recordHTTPFixture) *websocket.Conn {
	t.Helper()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(web.addr, "http")+"/api/web/live", &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": []string{graphOrigin}},
		HTTPClient: &http.Client{Jar: web.client.Jar},
	})
	if err != nil {
		t.Fatal(err)
	}
	return conn
}

func testLiveCardMemberEdit(t *testing.T, web recordHTTPFixture, team string, ticket records.Row) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	conn := dialRecordSocket(ctx, t, web)
	defer conn.CloseNow()
	type body = map[string]any
	if err := wsjson.Write(ctx, conn, body{"csrfToken": web.csrf, "object": "Team", "id": team, "query": body{"fields": []string{"tickets"}}}); err != nil {
		t.Fatal(err)
	}
	var ready socketEvent
	if err := wsjson.Read(ctx, conn, &ready); err != nil || ready.Type != "ready" || ready.Page == nil ||
		len(ready.Page.Items) != 1 || ready.Page.Items[0].ID != team || len(ready.Relations) != 0 {
		t.Fatal("expected team card", ready, err)
	}
	assertLinks(t, ready.Page.Items[0], "tickets", map[string]string{ticket.ID: "Inspect"})
	// Budget participates in the table but not in the projected link label.
	web.call("PATCH", web.recordsPath("Ticket")+"/"+ticket.ID, body{"version": ticket.Version,
		"values": body{"budgetValue": "23.45", "budgetCurrency": "RUB"}}, 200, nil)
	var event socketEvent
	if err := wsjson.Read(ctx, conn, &event); err != nil || event.Type != "update" || event.Selection != 1 ||
		event.Cursor <= ready.Cursor || event.Page != nil || len(event.Changes) != 0 || !slices.Equal(event.Relations, []string{"tickets"}) {
		t.Fatal("expected only a relation invalidation on the unchanged team card", event, err)
	}
}

// Changing the target and changing its title must both replace one complete
// row. The second update need not change the source record version.
func testLiveRelationTable(t *testing.T, web recordHTTPFixture, original, replacement records.Row) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	conn := dialRecordSocket(ctx, t, web)
	defer conn.CloseNow()
	type body = map[string]any
	const path = "parent:Tag.name"
	query := body{"fields": []string{"parent"}, "relatedFields": []string{path}, "search": "Alpha", "limit": 1}
	if err := wsjson.Write(ctx, conn, body{"csrfToken": web.csrf, "object": "LineItem", "query": query}); err != nil {
		t.Fatal(err)
	}
	receive := func(kind, target, name string) records.Row {
		t.Helper()
		var event socketEvent
		if err := wsjson.Read(ctx, conn, &event); err != nil || event.Type != kind || event.Page == nil || len(event.Page.Items) != 1 {
			t.Fatalf("expected one %s projection, got %+v: %v", kind, event, err)
		}
		row := event.Page.Items[0]
		if row.Values["parentId"] != target || row.Values["parentParentType"] != "Tag" || !row.RelationAccess["parent"].CanOpen ||
			row.Values["parentName"] != name || row.RelatedValues[path] != name || len(row.Values) != 3 {
			t.Fatal("inconsistent link or unrelated fields", row)
		}
		return row
	}
	row := receive("ready", original.ID, "Other")
	switchTarget := func(target records.Row) records.Row {
		t.Helper()
		var saved records.Row
		web.call("PATCH", web.recordsPath("LineItem")+"/"+row.ID, body{"version": row.Version, "values": body{
			"parentId": target.ID, "parentParentType": "Tag",
		}}, 200, &saved)
		result := receive("update", target.ID, target.Values["name"].(string))
		if result.ID != saved.ID || result.Version != saved.Version {
			t.Fatal("acknowledgement and socket disagree", saved, result)
		}
		return result
	}
	row = switchTarget(replacement)
	// The assignment advanced the replacement tag's inverse collection.
	replacement = web.get("Tag", replacement.ID)
	assertLinks(t, replacement, "lineItems", map[string]string{row.ID: "Alpha"})
	web.call("PATCH", web.recordsPath("Tag")+"/"+replacement.ID, body{"version": replacement.Version, "values": body{"name": "Renamed"}}, 200, nil)
	if updated := receive("update", replacement.ID, "Renamed"); updated.Version != row.Version || updated.ID != row.ID {
		t.Fatal("renaming the target changed the source", updated)
	}
	switchTarget(original)
}

func testLiveUpdates(t *testing.T, admin, creator, peer browserIAMClient, row records.Row) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	const object = "GroupProposal"
	const prefix = "/api/web/records/" + object + "/"
	path := prefix + row.ID
	dial := func(user browserIAMClient, after *int64, fields ...string) *websocket.Conn {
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
		if len(fields) > 0 {
			body["query"] = map[string]any{"fields": fields, "includeAvatar": false}
		}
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
	stranger := receive(dial(peer, nil, "name"), "revoked")
	if len(stranger.Changes) > 0 || len(stranger.Presence) > 0 || stranger.Page != nil {
		t.Fatal(stranger)
	}
	projected := dial(creator, nil, "name")
	initial := receive(projected, "ready")
	if initial.Selection != 1 || initial.Page == nil || initial.Page.Order == nil || len(*initial.Page.Order) != 1 || (*initial.Page.Order)[0] != row.ID ||
		len(initial.Page.Items) != 1 || len(initial.Page.Items[0].Values) != 1 || initial.Page.Items[0].Values["name"] != "Proposal" {
		t.Fatal("missing initial projection", initial)
	}
	watch := dial(creator, nil)
	first := receive(watch, "ready")
	// Hide the name before a concurrent save. Its new value must be sent
	// on reveal without waiting for another journal entry or reloading teams.
	reselect := func(n int64, fields ...string) socketEvent {
		t.Helper()
		if err := wsjson.Write(ctx, projected, map[string]any{"query": map[string]any{"fields": fields, "includeAvatar": false}}); err != nil {
			t.Fatal(err)
		}
		for {
			evt := receive(projected, "update")
			if evt.Selection == n && evt.Page != nil {
				return evt
			}
		}
	}
	hidden := reselect(2, "teams")
	if len(hidden.Page.Items) != 1 || len(hidden.Page.Items[0].Values) != 1 || hidden.Page.Items[0].Values["teams"] == nil {
		t.Fatal("column replacement retained hidden values", hidden.Page)
	}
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
	if change.Page != nil || len(change.Changes) != 1 || change.Changes[0].ID != row.ID || change.Changes[0].Action != "update" || change.Changes[0].Version != saved.Version || change.Cursor <= first.Cursor {
		t.Fatal(change)
	}
	for {
		event := receive(projected, "update")
		if event.Page == nil {
			continue // presence
		}
		if event.Selection != 2 || event.Page.Order != nil || len(event.Changes) != 0 || len(event.Page.Items) != 1 ||
			event.Page.Items[0].Version != saved.Version || len(event.Page.Items[0].Values) != 1 || event.Page.Items[0].Values["teams"] == nil {
			t.Fatal("unexpected projected change", event)
		}
		break
	}
	revealed := reselect(3, "teams", "name")
	if len(revealed.Page.Items) != 0 || len(revealed.Page.Extend) != 1 || len(revealed.Page.Extend[0].Values) != 1 ||
		revealed.Page.Extend[0].Values["name"] != "Revised" || revealed.Page.Extend[0].Version != saved.Version {
		t.Fatal("expected only the current value of the added column", revealed.Page)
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
	if event := receive(projected, "revoked"); event.Page != nil {
		t.Fatal("revocation retained a page", event)
	}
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

// An empty subscription belongs to the signed-in workspace, independent of
// any card or table that happens to be mounted in the same tab.
func watchWorkspace(t *testing.T, user browserIAMClient) func(string, ...string) {
	t.Helper()
	var session struct{ CSRFToken string }
	user.call("GET", "/api/web/iam/session", "", nil, 200, &session)
	ctx := t.Context()
	socket, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(user.base, "http")+"/api/web/live", &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": []string{user.origin}},
		HTTPClient: &http.Client{Jar: user.client.Jar},
	})
	if err != nil {
		t.Fatal(err)
	}
	return subscribeWorkspace(t, socket, session.CSRFToken)
}

func subscribeWorkspace(t *testing.T, socket *websocket.Conn, csrf string) func(string, ...string) {
	t.Helper()
	t.Cleanup(func() { _ = socket.CloseNow() })
	if err := wsjson.Write(t.Context(), socket, map[string]string{"csrfToken": csrf}); err != nil {
		t.Fatal(err)
	}
	receive := func(kind string, settings ...string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
		defer cancel()
		var frame socketEvent
		if err := wsjson.Read(ctx, socket, &frame); err != nil || frame.Type != kind || !slices.Equal(frame.Settings, settings) ||
			len(frame.Changes) != 0 || frame.Page != nil || frame.Cursor != 0 {
			t.Fatalf("expected %s %v, got %+v: %v", kind, settings, frame, err)
		}
	}
	receive("ready")
	return receive
}

// Task projections such as the list and Gantt chart share the personal
// socket. The signal must cover records outside the current selection.
func testLiveTaskWorkspace(t *testing.T, web, public recordHTTPFixture) {
	web.T, public.T = t, t
	expect := subscribeWorkspace(t, dialRecordSocket(t.Context(), t, web), web.csrf)
	type body = map[string]any
	var task records.Row
	public.call("POST", public.recordsPath("Task"), body{"values": body{"name": "Remote"}}, 201, &task)
	expect("update", "tasks")
	checkInbox := func(count int) {
		t.Helper()
		for _, group := range []string{"", "status", "assignee"} {
			var page tasks.Page
			web.call("POST", "/api/web/tasks/query", tasks.Query{
				Scope: "inbox", Fields: []string{"status", "assignee"}, GroupBy: group, IncludeTotal: true,
			}, 200, &page)
			if page.Total == nil || *page.Total != int64(count) || len(page.Items) != count || count == 1 && page.Items[0].ID != task.ID {
				t.Fatal("inbox", group, count, page)
			}
			if group != "" && (len(page.Columns) != count || count == 1 && page.Columns[0].Total != 1) {
				t.Fatal("inbox columns", group, page.Columns)
			}
		}
	}
	checkInbox(1)
	path := public.recordsPath("Task") + "/" + task.ID
	public.call("PATCH", path, body{"values": body{"name": "Renamed"}, "version": task.Version}, 200, &task)
	expect("update", "tasks")
	var list records.Row
	public.call("POST", public.recordsPath("TaskList"), body{"values": body{"name": "Production"}}, 201, &list)
	expect("update", "taskLists")
	listPath := public.recordsPath("TaskList") + "/" + list.ID
	public.call("PATCH", listPath, body{"values": body{"name": "Mastering"}, "version": list.Version}, 200, &list)
	expect("update", "taskLists")
	public.call("PATCH", path, body{"values": body{"listId": list.ID}, "version": task.Version}, 200, &task)
	expect("resync")
	checkInbox(0)
	public.call("PATCH", path, body{"values": body{"listId": nil}, "version": task.Version}, 200, &task)
	checkInbox(1)
	public.call("DELETE", fmt.Sprintf("%s?version=%d", path, task.Version), nil, 204, nil)
	public.call("DELETE", fmt.Sprintf("%s?version=%d", listPath, list.Version), nil, 204, nil)
}

// The browser continues a live selection over HTTP. The same field rules
// must apply, without projecting the rule's private input or extending v1.
func testListContinuation(t *testing.T, web, public recordHTTPFixture) {
	web.T, public.T = t, t
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	conn := dialRecordSocket(ctx, t, web)
	defer conn.CloseNow()
	type body = map[string]any
	query := body{"watchContinuation": true, "fields": []string{"name", "choice"}, "limit": 1, "sort": []body{{"field": "name"}}}
	if err := wsjson.Write(ctx, conn, body{"csrfToken": web.csrf, "object": "LineItem", "query": query}); err != nil {
		t.Fatal(err)
	}
	var ready struct {
		Type string
		Page records.QueryPage
	}
	if err := wsjson.Read(ctx, conn, &ready); err != nil || ready.Type != "ready" {
		t.Fatal("expected live list", ready, err)
	}
	delete(query, "watchContinuation")
	next := ready.Page.NextCursor
	page := ready.Page
	for index, name := range []string{"Alpha", "Beta", "Gamma"} {
		if index > 0 {
			query["cursor"], query["includeRuleStates"] = page.NextCursor, true
			page = records.QueryPage{}
			web.call("POST", web.recordsPath("LineItem")+"/query", query, 200, &page)
		}
		if len(page.Items) != 1 || page.Items[0].Values["name"] != name || (page.NextCursor == "") != (index == 2) {
			t.Fatal(name, page)
		}
		row := page.Items[0]
		visible := row.RuleStates["choice"].Visible
		if _, exposed := row.Values["limit"]; exposed || visible == nil || *visible != (name != "Gamma") {
			t.Fatal("inconsistent list projection", row)
		}
	}
	delete(query, "cursor")
	web.call("POST", web.recordsPath("LineItem")+"/query", query, 400, nil)
	delete(query, "includeRuleStates")
	var standard records.QueryPage
	public.call("POST", public.recordsPath("LineItem")+"/query", query, 200, &standard)
	if standard.NextCursor == "" {
		t.Fatal("expected a public continuation")
	}
	query["cursor"], query["includeRuleStates"] = standard.NextCursor, true
	public.call("POST", public.recordsPath("LineItem")+"/query", query, 400, nil)

	// A change on the last page must also wake the list. No field values or
	// identities outside the live page belong on the socket.
	path := web.recordsPath("LineItem") + "/" + page.Items[0].ID
	var edited records.Row
	web.call("PATCH", path, body{"version": page.Items[0].Version, "values": body{"limit": 9}}, 200, &edited)
	var update struct {
		Type string
		Page records.QueryPage
	}
	if err := wsjson.Read(ctx, conn, &update); err != nil || update.Type != "update" || len(update.Page.Items) != 0 || update.Page.NextCursor != next {
		t.Fatal("missing continuation refresh", err, update)
	}
	web.call("PATCH", path, body{"version": edited.Version, "values": body{"limit": 8}}, 200, nil)
}

// Three tabs with a workspace, table and saved card used to exhaust the
// per-account socket quota before the third card received its first page.
func TestWorkspaceLiveTabsAndHTTPSnapshot(t *testing.T) {
	web := newRecordTestServer(t).web
	type body = map[string]any
	var task records.Row
	web.call("POST", web.recordsPath("Task"), body{"values": body{"name": "First"}}, 201, &task)
	query := body{"fields": []string{"name"}}
	card := body{"object": "Task", "id": task.ID, "query": query}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	var tabs []*websocket.Conn
	for range 3 {
		conn := dialRecordSocket(ctx, t, web)
		defer conn.CloseNow()
		tabs = append(tabs, conn)
		for i, sub := range []body{{}, {"object": "Task", "query": query}, {"object": "Task", "id": task.ID, "query": query}} {
			sub["stream"], sub["csrfToken"] = i+1, web.csrf
			if err := wsjson.Write(ctx, conn, sub); err != nil {
				t.Fatal(err)
			}
			var event socketEvent
			if err := wsjson.Read(ctx, conn, &event); err != nil || event.Type != "ready" || event.Stream != int64(i+1) {
				t.Fatal(i, event, err)
			}
			if i > 0 && (event.Page == nil || len(event.Page.Items) != 1 || event.Page.Items[0].ID != task.ID) {
				t.Fatal("missing initial task", event)
			}
		}
	}
	web.call("PATCH", web.recordsPath("Task")+"/"+task.ID, body{"version": task.Version, "values": body{"name": "Revised"}}, 200, nil)
	for _, conn := range tabs {
		var updated [3]bool
		for range 3 {
			var event socketEvent
			if err := wsjson.Read(ctx, conn, &event); err != nil || event.Type != "update" || event.Stream < 1 || event.Stream > 3 || updated[event.Stream-1] {
				t.Fatal(event, err)
			}
			updated[event.Stream-1] = true
			if event.Stream == 1 {
				if !slices.Contains(event.Settings, "tasks") {
					t.Fatal("missing task signal", event)
				}
			} else if event.Page == nil || len(event.Page.Items) != 1 || event.Page.Items[0].Values["name"] != "Revised" {
				t.Fatal("missing projection", event)
			}
		}
	}
	var fallback socketEvent
	web.call("POST", "/api/web/live/snapshot", card, 200, &fallback)
	if fallback.Type != "ready" || fallback.Stream != 0 || fallback.Page == nil || len(fallback.Page.Items) != 1 || fallback.Page.Items[0].Values["name"] != "Revised" {
		t.Fatal(fallback)
	}
}
