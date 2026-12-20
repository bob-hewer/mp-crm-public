package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

func TestOutgoingPreview(t *testing.T) {
	f := workflowDB(t)
	h := outgoingServer(t, f, func(context.Context, string, workflows.HTTPPayload) (workflows.HTTPResponse, error) {
		t.Error("preview sent a request")
		return workflows.HTTPResponse{}, nil
	})
	row := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Preview", "qty": 42})
	input := strings.Replace(outgoingInput, "{", `{"recordId":"`+row.ID+`",`, 1)
	code, raw, err := h.execute(t, "POST", outgoingPath+"/preview", input, "")
	var result integrations.OutgoingExample
	var body workflows.HTTPRecord
	if code != 200 || err != nil || json.Unmarshal([]byte(raw), &result) != nil || result.Version != row.Version ||
		len(result.Items) != 1 || result.Items[0].Destination != "primary" || result.Items[0].URL != "https://receiver.example.test/private-path" ||
		result.Method != "POST" || result.ContentType != "application/json" || json.Unmarshal([]byte(result.Body), &body) != nil ||
		body.ID != row.ID || body.Event != "test" || body.Timestamp.IsZero() || len(body.Data) != 1 || body.Data["name"] != "Preview" {
		t.Fatal("invalid example", code, err, raw)
	}
	rows := f.rows()
	if len(rows) != 1 || rows[0].Version != row.Version || rows[0].ID != row.ID {
		t.Fatal("preview changed record")
	}
	rules, err := f.ListOutgoing(t.Context(), f.admin, "", 10, 0)
	if err != nil || len(rules.Items) != 0 {
		t.Fatal("preview saved draft", err)
	}
}

func TestOutgoingExampleChanges(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	var received []string
	h := outgoingServer(t, f, func(_ context.Context, _ string, p workflows.HTTPPayload) (workflows.HTTPResponse, error) {
		received = append(received, string(p.Body))
		return workflows.HTTPResponse{Status: 200, Body: map[string]any{"accepted": true}}, nil
	})
	row := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Do not send", "qty": 42})
	row, err := f.Update(ctx, f.admin, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"qty": nil}})
	if err != nil {
		t.Fatal(err)
	}
	input := strings.Replace(outgoingInput, `"create"`, `"update"`, 1)
	input = strings.Replace(input, `"bodyMode":"fields","bodyFields":["name"]`, `"bodyMode":"changes"`, 1)
	input = strings.Replace(input, "{", `{"recordId":"`+row.ID+`",`, 1)
	code, raw, err := h.execute(t, "POST", outgoingPath+"/preview", input, "")
	var preview integrations.OutgoingExample
	if err != nil || code != 200 || len(received) != 0 || json.Unmarshal([]byte(raw), &preview) != nil ||
		!strings.Contains(preview.Body, `"before":{"qty":42}`) || !strings.Contains(preview.Body, `"after":{"qty":null}`) || strings.Contains(preview.Body, "Do not send") {
		t.Fatal("expected the visible change", err, raw)
	}
	input = strings.Replace(input, "{", fmt.Sprintf(`{"version":%d,"preparedAt":"%s",`, row.Version, preview.PreparedAt.Format(time.RFC3339Nano)), 1)
	code, raw, err = h.execute(t, "POST", outgoingPath+"/test", input, "")
	var result integrations.OutgoingExample
	if err != nil || code != 200 || len(received) != 1 || received[0] != preview.Body || json.Unmarshal([]byte(raw), &result) != nil ||
		len(result.Items) != 1 || result.Items[0].Response != `{"accepted":true}` || result.Items[0].Status != 200 {
		t.Fatal("expected one request and response", err, raw)
	}
	if _, err = f.Update(ctx, f.admin, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"qty": 15}}); err != nil {
		t.Fatal(err)
	}
	if _, _, err = h.execute(t, "POST", outgoingPath+"/test", input, ""); !errors.Is(err, records.ErrConflict) || len(received) != 1 {
		t.Fatal("sent a different record version", err)
	}
}

func TestOutgoingExampleLeavesPendingDeliveries(t *testing.T) {
	f := workflowDB(t)
	received := make(chan string, 4)
	secondary := make(chan struct{})
	h := outgoingServer(t, f, func(ctx context.Context, id string, p workflows.HTTPPayload) (workflows.HTTPResponse, error) {
		received <- id
		if strings.HasSuffix(p.URL, "/extra") {
			close(secondary)
			return workflows.HTTPResponse{}, errors.New("private-transport-error")
		}
		select {
		case <-secondary:
		case <-time.After(3 * time.Second):
			t.Error("one address blocked the other")
		}
		return workflows.HTTPResponse{Status: 429}, nil
	})
	var saved integrations.OutgoingRule
	if code, raw, err := h.execute(t, "POST", outgoingPath, twoDestinations(), ""); err != nil || code != 201 || json.Unmarshal([]byte(raw), &saved) != nil {
		t.Fatal("setup failed", err)
	}
	row := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Queued"})
	history := func() string {
		t.Helper()
		code, raw, err := h.execute(t, "GET", outgoingPath+"/"+saved.ID+"/history", "", "")
		if err != nil || code != 200 || strings.Count(raw, `"state":"queued"`) != 2 {
			t.Fatal("missing jobs", err)
		}
		return raw
	}
	before := history()
	input := integrations.ExampleInput{OutgoingRule: saved, RecordID: row.ID, Version: row.Version, PreparedAt: time.Now().UTC()}
	body, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	code, raw, err := h.execute(t, "POST", outgoingPath+"/test", string(body), "")
	var result integrations.OutgoingExample
	if err != nil || code != 200 || strings.Contains(raw, "private-") || json.Unmarshal([]byte(raw), &result) != nil || len(result.Items) != 2 ||
		result.Items[0].Status != 429 || !result.Items[1].Failed || len(received) != 2 || history() != before {
		t.Fatal("test interfered with a pending delivery or exposed transport details", err)
	}
	for range 2 {
		if strings.Contains(before, <-received) {
			t.Fatal("test claimed a queued delivery")
		}
	}
}

// A manual 429 must neither consume an automatic attempt nor extend the
// receiver's existing Retry-After deadline.
func TestOutgoingExampleDuringQuotaPause(t *testing.T) {
	s := pacedRequests(t)
	rule := s.createRule(strings.Replace(outgoingInput, `"method"`, limitedRequest+`,"method"`, 1))
	s.reply = func(httpAttempt) (workflows.HTTPResponse, error) {
		switch len(s.attempts) {
		case 1:
			return workflows.HTTPResponse{Status: 429, RetryAfter: "120"}, nil
		case 2:
			return workflows.HTTPResponse{Status: 429, RetryAfter: "3600"}, nil
		default:
			return workflows.HTTPResponse{Status: 204}, nil
		}
	}
	row := fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order"})
	s.drainReady()
	s.advance(119 * time.Second)
	if len(s.attempts) != 1 {
		t.Fatal("expected an automatic pause")
	}
	input := integrations.ExampleInput{OutgoingRule: rule, RecordID: row.ID}
	preview, err := s.OutgoingExample(t.Context(), s.admin, input, false)
	if err != nil || len(s.attempts) != 1 {
		t.Fatal("preview during pause", err)
	}
	input.Version, input.PreparedAt = preview.Version, preview.PreparedAt
	result, err := s.OutgoingExample(t.Context(), s.admin, input, true)
	if err != nil || len(result.Items) != 1 || result.Items[0].Status != 429 || len(s.attempts) != 2 || s.attempts[0].id == s.attempts[1].id {
		t.Fatal("the pause blocked the manual test", err)
	}
	s.advance(time.Second)
	if len(s.attempts) != 3 || s.attempts[2].id != s.attempts[0].id {
		t.Fatal("the test moved the automatic retry")
	}
	history, err := s.OutgoingHistory(t.Context(), s.admin, rule.ID)
	if err != nil || len(history) != 1 || history[0].State != "delivered" {
		t.Fatal("unexpected history", err)
	}
}
