package app

import (
	"encoding/json"
	"fmt"
	"testing"

	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
)

func TestKanbanContinuationAcrossBrowserSessions(t *testing.T) {
	server := newRecordTestServer(t)
	web, other := server.web, server.login(t)
	const manager = "/api/web/admin/metadata"
	const route = "/api/web/presentation/kanban"
	type body = map[string]any
	var catalog struct{ Revision string }
	web.call("GET", manager, nil, 200, &catalog)
	web.call("POST", manager, body{"revision": catalog.Revision, "objects": body{
		"Proposal": json.RawMessage(`{"fields":{"phase":{"type":"enum","settings":{"options":["new","closed"]}}}}`),
	}}, 200, nil)
	for i := range 200 {
		web.call("POST", web.recordsPath("Proposal"), body{"values": body{
			"name": fmt.Sprintf("Offer %03d", i), "phase": "new",
		}}, 201, nil)
	}
	var moved records.Row
	web.call("POST", web.recordsPath("Proposal"), body{"values": body{"name": "Offer signed", "phase": "closed"}}, 201, &moved)
	web.call("POST", web.recordsPath("Proposal"), body{"values": body{"name": "Excluded", "phase": "new"}}, 201, nil)
	query := body{"fields": []string{"name", "phase"}, "limit": 30, "search": "Offer", "includeAvatar": false}
	read := func(cursor string, status int) presentation.BoardPage {
		t.Helper()
		columns := []body{{"value": "new"}, {"value": "closed"}, {"value": nil}}
		if cursor != "" {
			columns = []body{{"value": "new", "cursor": cursor}}
		}
		var board presentation.BoardPage
		web.call("POST", route, body{"object": "Proposal", "groupBy": "phase", "query": query, "manual": true, "columns": columns}, status, &board)
		if status == 200 && len(board.Columns) != len(columns) {
			t.Fatalf("expected %d columns, got %d", len(columns), len(board.Columns))
		}
		return board
	}
	first := read("", 200)
	open := first.Columns[0]
	if len(open.Items) != 30 || *open.Total != 200 || open.NextCursor == "" || *first.Columns[1].Total != 1 || *first.Columns[2].Total != 0 {
		t.Fatal("wrong authorized page or counts")
	}
	second := read(open.NextCursor, 200).Columns[0]
	if len(second.Items) != 30 || *second.Total != 200 || second.NextCursor == "" {
		t.Fatal("wrong continuation")
	}
	// A second session inserts a card at the boundary. Replaying the old
	// cursor must fail and the new page must keep its original neighbours.
	other.idempotencyKey = records.NewID()
	other.call("POST", route+"/move", body{"object": "Proposal", "groupBy": "phase", "id": moved.ID,
		"version": moved.Version, "value": "new", "position": body{
			"boardVersion": first.BoardVersion, "after": open.Items[29].ID,
		}}, 200, nil)
	read(open.NextCursor, 400)
	fresh := read("", 200)
	page := fresh.Columns[0]
	if *page.Total != 201 || *fresh.Columns[1].Total != 0 || len(page.Items) != 30 || page.Items[29].ID != open.Items[29].ID {
		t.Fatal("wrong first page after move")
	}
	next := read(page.NextCursor, 200).Columns[0]
	if len(next.Items) != 30 || next.Items[0].ID != moved.ID || next.Items[1].ID != second.Items[0].ID {
		t.Fatal("wrong placement across pages")
	}
}
