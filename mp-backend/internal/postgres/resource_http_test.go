package postgres

import (
	"encoding/json"
	"errors"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
)

func TestResourceHTTP(t *testing.T) {
	repo, _, p := recordFixture(t, nil)
	room := fCreate(t, repo, p, "PlanningResource", map[string]any{"name": "Room", "capacity": 1, "kind": "place", "timeZone": "UTC"})
	h := recordhttp.Handler{Repository: repo, Snapshot: repo.snapshot}
	request := func(path, body, key string, want int) string {
		t.Helper()
		req := httptest.NewRequest("POST", "/planning/"+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if key != "" {
			req.Header.Set("Idempotency-Key", key)
		}
		route, ok := recordhttp.Match(req.URL.Path)
		if !ok || !route.BrowserOnly() || route.Methods != "POST" {
			t.Fatal(path, route)
		}
		reply, err := h.Execute(httptest.NewRecorder(), req, p, route)
		if err != nil {
			if status := recordhttp.Failure(err).Status; status != want {
				t.Fatalf("%s: %v (%d)", path, err, status)
			}
			return recordhttp.Failure(err).Code
		}
		raw, err := json.Marshal(reply.Body)
		if err != nil || reply.Status != want {
			t.Fatalf("%s: %s (%d): %v", path, raw, reply.Status, err)
		}
		return string(raw)
	}
	id := room.ID
	window := `"start":"2026-03-02T10:00:00Z","end":"2026-03-02T11:00:00Z"`
	available := `{` + window + `,"durationSeconds":3600,"requirements":[{"resourceId":"` + id + `","quantity":1}]}`
	if !strings.Contains(request("availability", available, "", 200), "10:00:00Z") {
		t.Fatal("missing interval")
	}
	request("availability", strings.Replace(available, "quantity", "Quantity", 1), "", 400)
	request("availability", strings.Replace(available, "00Z", "00", 1), "", 400)
	create := `{` + window + `,"name":"Visit","allocations":[{"resourceId":"` + id + `","quantity":1,"resourceVersion":1}]}`
	ordinary := fCreate(t, repo, p, "Task", map[string]any{"name": "Ordinary", "assigneeId": p.SubjectID})
	taskBooking := `{"taskId":"` + ordinary.ID + `","taskVersion":1,` + create[1:]
	request("reservations/create", taskBooking, "ordinary", 409)
	request("reservations/create", create, "", 400)
	request("reservations/create", strings.Replace(create, `"resourceVersion":1`, `"resourceVersion":null`, 1), "bad", 400)
	request("reservations/create", strings.Replace(create, `"quantity":1`, `"quantity":1,"extra":false`, 1), "bad", 400)
	body := request("reservations/create", create, "reserve", 201)
	var row records.Row
	if err := json.Unmarshal([]byte(body), &row); err != nil || row.ID == "" {
		t.Fatal(err, body)
	}
	if detail, err := repo.Get(t.Context(), p, "Booking", row.ID); err != nil || !slices.Equal(detail.BookingActions, []string{"update", "delete"}) {
		t.Fatal("missing action hints", detail, err)
	}
	if replay := request("reservations/create", create, "reserve", 201); body != replay {
		t.Fatal("retry changed response")
	}
	request("reservations/create", strings.Replace(create, "Visit", "Other", 1), "reserve", 409)
	if got := request("availability", available, "", 200); got != "[]" {
		t.Fatal(got)
	}
	if page := request("calendar", `{`+window+`,"resourceIds":["`+id+`"]}`, "", 200); !strings.Contains(page, row.ID) {
		t.Fatal(page)
	}
	request("backlog", "{}", "", 200)
	source := fCreate(t, repo, p, "TaskList", map[string]any{"name": "Studio", "bookingEnabled": true})
	request("backlog", `{"listId":"`+source.ID+`"}`, "", 200)
	request("backlog", `{"sourceObject":"Task","listId":"`+source.ID+`"}`, "", 400)
	request("backlog", `{"sourceObject":"User"}`, "", 400)
	request("backlog", `{"sourceObject":null}`, "", 400)
	request("backlog", `{"listId":"invalid"}`, "", 400)
	request("assignments", `{"taskId":"`+records.NewID()+`"}`, "", 404)
	change := `{"id":"` + row.ID + `","version":1,` + strings.Replace(create[1:], "Visit", "New", 1)
	fCreate(t, repo, p, "ResourceWorkingHours", map[string]any{"name": "Monday", "resourceId": id, "weekday": 1, "startMinute": 600, "endMinute": 720})
	if code := request("reservations/change", strings.ReplaceAll(change, "03-02", "03-03"), "closed", 409); code != "BOOKING_OUTSIDE_HOURS" {
		t.Fatal(code)
	}
	otherWindow := strings.NewReplacer("10:00:00", "11:00:00", "11:00:00", "12:00:00")
	request("reservations/create", otherWindow.Replace(create), "second", 201)
	if code := request("reservations/change", otherWindow.Replace(change), "busy", 409); code != "BOOKING_BUSY" {
		t.Fatal(code)
	}
	if got := request("availability", available, "", 200); got != "[]" {
		t.Fatal("failed move released the original interval", got)
	}
	editing := `{"bookingId":"` + row.ID + `","bookingVersion":1,` + available[1:]
	if got := request("availability", editing, "", 200); !strings.Contains(got, "10:00:00Z") {
		t.Fatal(got)
	}
	if got := request("availability", otherWindow.Replace(editing), "", 200); got != "[]" {
		t.Fatal("another booking is still busy", got)
	}
	request("reservations/change", change, "change", 200)
	request("availability", editing, "", 409)
	if code := request("reservations/change", change, "stale", 409); code != "RECORD_VERSION_CONFLICT" {
		t.Fatal(code)
	}
	request("reservations/release", `{"id":"`+row.ID+`","version":2}`, "release", 204)
}

func TestResourceManagedCapabilities(t *testing.T) {
	r, _, p := recordFixture(t, nil)
	ctx := t.Context()
	room := fCreate(t, r, p, "PlanningResource", map[string]any{"name": "Room", "capacity": 1, "kind": "place", "timeZone": "UTC"})
	row, err := r.Reserve(ctx, p, reservationFixture(room))
	if err != nil {
		t.Fatal(err)
	}
	for _, obj := range []string{"Booking", "Occupancy"} {
		schema, err := r.RecordSchema(ctx, p, obj)
		if err != nil || schema.Fields["name"].Create || schema.Fields["name"].Update {
			t.Fatal(obj, schema.Fields["name"], err)
		}
	}
	node := records.Node{Object: "Booking", ID: row.ID, Version: row.Version, Values: map[string]any{"name": "direct"}}
	for _, selected := range []map[records.Ref]map[string]any{nil, {{Object: "Booking", ID: row.ID}: node.Values}} {
		if _, err := r.ValidateEdits(ctx, p, node, nil, selected); !errors.Is(err, records.ErrForbidden) {
			t.Fatalf("direct validation returned %v", err)
		}
	}
	caps, err := r.Capabilities(ctx, p, "Booking", []string{row.ID}, false)
	if err != nil || len(caps.Items) != 1 || !slices.Equal(caps.Items[0].Actions, []string{"read"}) {
		t.Fatal(caps, err)
	}
	if _, err := r.Update(ctx, p, "Booking", row.ID, records.Change{Version: row.Version, Values: map[string]any{"name": "direct"}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
}
