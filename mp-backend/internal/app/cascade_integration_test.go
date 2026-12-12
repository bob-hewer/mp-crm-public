package app

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
)

func checkLifecycleAPI(t *testing.T, web recordHTTPFixture) {
	web.T = t
	web.idempotencyKey = ""
	var catalog struct{ Revision string }
	const manager = "/api/web/admin/metadata"
	type body = map[string]any
	web.call("GET", manager, nil, 200, &catalog)
	web.call("POST", manager, body{"revision": catalog.Revision, "objects": map[string]json.RawMessage{
		"Charge":  json.RawMessage(`{"fields":{"qty":{"type":"decimal"},"price":{"type":"decimal"},"total":{"type":"expression","settings":{"expressionTemplate":{"source":"{qty} * {price}"}}}}}`),
		"Booking": json.RawMessage(`{"fields":{"closed":{"type":"boolean"},"reason":{"type":"short_text","settings":{"rules":{"required":[{"field":"closed","op":"eq","value":true}]}}}}}`),
		"Seat":    json.RawMessage(`{"fields":{"booking":{"type":"relation"}},"relations":{"booking":{"targets":["Booking"],"cascadeDelete":true}}}`),
	}}, 200, nil)
	checkDraftOverflow(t, web)
	var a, b, closed records.Row
	web.call("POST", web.recordsPath("Booking"), body{"values": body{"name": "new"}}, 201, &a)
	path := web.recordsPath("Booking") + "/" + a.ID
	web.call("PATCH", path, body{"version": a.Version, "values": body{"closed": true}}, 200, &closed)
	if len(closed.Warnings) != 1 || closed.Warnings[0].Field != "reason" || len(closed.Warnings[0].CausedBy) != 1 || closed.Warnings[0].CausedBy[0].Field != "closed" {
		t.Fatal(closed)
	}
	web.call("POST", web.recordsPath("Seat"), body{"values": body{"name": "01", "bookingId": a.ID}}, 201, &b)
	var rejected struct {
		Action string
		Error  string
		Issues []records.FieldError
	}
	web.call("PATCH", path, body{"version": closed.Version, "values": body{"reason": nil}}, 400, &rejected)
	if rejected.Action != "update" || rejected.Error != "invalid_record" || len(rejected.Issues) != 1 || rejected.Issues[0].Field != "reason" || rejected.Issues[0].Code != "required" {
		t.Fatal(rejected)
	}
	var ready records.Row
	web.call("PATCH", path, body{"version": closed.Version, "values": body{"reason": "cancelled"}}, 200, &ready)
	if len(ready.Warnings) != 0 {
		t.Fatal(ready)
	}
	var impact records.LifecyclePreview
	web.call("POST", path+"/lifecycle-preview", body{"version": ready.Version, "action": "delete"}, 200, &impact)
	if impact.Total != 2 || impact.Counts["Seat"] != 1 {
		t.Fatal(impact)
	}
	web.call("DELETE", fmt.Sprintf("%s?version=%d", path, ready.Version), nil, 204, nil)
	web.call("GET", web.recordsPath("Seat")+"/"+b.ID, nil, 404, nil)
	web.call("POST", web.recordsPath("Booking")+"/trash/"+a.ID+"/restore", body{"version": ready.Version + 1}, 200, nil)
	if web.get("Seat", b.ID).Values["bookingId"] != a.ID {
		t.Fatal("missing restored relation")
	}
}

func checkDraftOverflow(t *testing.T, web recordHTTPFixture) {
	t.Helper()
	type body = map[string]any
	path := web.recordsPath("Charge") + "/drafts"
	var draft, ok, current records.DraftView
	web.call("POST", path, nil, 201, &draft)
	path += "/" + draft.ID
	web.call("PATCH", path, body{"revision": draft.Revision, "values": body{"qty": strings.Repeat("9", 1000), "price": "1"}}, 200, &ok)
	var rejected struct {
		Action string
		Issues []records.FieldError
	}
	web.call("PATCH", path, body{"revision": ok.Revision, "values": body{"price": "2"}}, 400, &rejected)
	if rejected.Action != "draft_patch" || len(rejected.Issues) != 1 {
		t.Fatal(rejected)
	}
	issue := rejected.Issues[0]
	if issue.Code != "calculation_overflow" || issue.Field != "total" || len(issue.CausedBy) != 1 || issue.CausedBy[0].Field != "price" {
		t.Fatal(issue)
	}
	web.call("GET", path, nil, 200, &current)
	if current.Revision != ok.Revision || current.Values["price"] != "1" {
		t.Fatal("failed edit changed draft", current.Revision)
	}
	web.call("DELETE", fmt.Sprintf("%s?revision=%d", path, current.Revision), nil, 204, nil)
}
