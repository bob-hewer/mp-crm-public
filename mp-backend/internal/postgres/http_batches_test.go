package postgres

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

func (s *pacingScenario) notes(count int) []string {
	s.Helper()
	ids := make([]string, count)
	for i := range ids {
		ids[i] = fCreate(s.T, s.RecordRepository, s.admin, "Note", map[string]any{"name": fmt.Sprintf("Note %d", i)}).ID
	}
	return ids
}

func (s *pacingScenario) selectionAction(target, field, options string) string {
	s.Helper()
	http := `{"origin":"https://receiver.example.test","method":"POST","url":{"literal":"/private-path"},` + options + `"bodyMode":"fields","bodyFields":["` + field + `"]}`
	if target == "step" {
		s.publish(target, `{"label":"Send","object":"Note","scope":"selection","placements":["button"],"start":"request","nodes":{
 "request":{"kind":"http","next":"finish","http":`+http+`},"finish":{"kind":"end","result":{"ref":"request.status"}}}}`)
		return target
	}
	rule := s.createRule(`{"label":"Send","active":true,"object":"Note","scope":"record","trigger":{},"http":` + http + `}`)
	edit := `{"revision":0,"outgoingId":"` + rule.ID + `","settings":{"label":"Send","scope":"selection","object":"Note","placements":["button"]}}`
	if status, _, err := s.server.execute(s.T, "PUT", "/admin/workflow-actions/"+target, edit, ""); status != 200 || err != nil {
		s.Fatal(status, err)
	}
	return rule.ID
}

func (s *pacingScenario) launchSelection(target string, ids []string) string {
	s.Helper()
	body, _ := json.Marshal(workflows.Input{IDs: ids})
	status, raw, err := s.server.execute(s.T, "POST", "/actions/"+target+"/run", string(body), records.NewID())
	var receipt workflows.Receipt
	if err != nil || status != 202 || json.Unmarshal([]byte(raw), &receipt) != nil || !records.ValidID(receipt.ID) {
		s.Fatal("launch selection", status, err, raw)
	}
	return receipt.ID
}

func TestWorkflowAndOutgoingHTTPSelection(t *testing.T) {
	for _, target := range []string{"step", "hook"} {
		t.Run(target, func(t *testing.T) {
			s := pacedRequests(t)
			ids := s.notes(21)
			for _, option := range []string{"", `"batchSize":10,`} {
				key := target
				if target == "hook" && option != "" {
					key = "batchedHook"
				}
				s.selectionAction(key, "name", option)
				s.attempts = nil
				run := s.launchSelection(key, ids)
				s.drainReady()
				if target == "step" && s.run(run).Status != "completed" {
					t.Fatal(s.run(run))
				}
				want := 21
				if option != "" {
					want = 3
				}
				if len(s.attempts) != want {
					t.Fatalf("got %d requests, want %d", len(s.attempts), want)
				}
				next := 0
				for _, attempt := range s.attempts {
					var items []workflows.HTTPRecord
					if option == "" {
						var item workflows.HTTPRecord
						if err := json.Unmarshal(attempt.body, &item); err != nil {
							t.Fatal(err)
						}
						items = []workflows.HTTPRecord{item}
					} else if err := json.Unmarshal(attempt.body, &items); err != nil || len(items) != min(10, len(ids)-next) {
						t.Fatal("batch", next, len(items), err)
					}
					for _, item := range items {
						if item.ID != ids[next] || item.Data["name"] != fmt.Sprintf("Note %d", next) || len(item.Data) != 1 || item.Timestamp.IsZero() {
							t.Fatal("record", next, item)
						}
						next++
					}
				}
			}
		})
	}
}

func TestWorkflowAndOutgoingHTTPBatchBytes(t *testing.T) {
	for _, target := range []string{"step", "hook"} {
		t.Run(target, func(t *testing.T) {
			repo, pool, admin := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"body":{"type":"long_text"}}}`)}})
			queue, err := (&Service{sessionPool: pool}).OpenJobs(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			s := paceFixture(&workflowFixture{t, repo, pool, admin, queue})
			s.selectionAction(target, "body", `"batchSize":2,`)
			var ids []string
			for _, size := range []int{25_000, 25_000, 1, 50_000} {
				row := fCreate(t, repo, admin, "Note", map[string]any{"name": "Example", "body": strings.Repeat("я", size)})
				ids = append(ids, row.ID)
			}
			if target == "step" {
				run := s.launchSelection(target, ids)
				s.drainReady()
				got := s.run(run)
				if got.Status != "failed" || len(got.History) != 1 || got.History[0].Status != "httpRecordTooLarge" {
					t.Error("missing size error", got.Status, got.History)
				}
			} else {
				body, _ := json.Marshal(workflows.Input{IDs: ids})
				_, _, err := s.server.execute(t, "POST", "/actions/hook/run", string(body), records.NewID())
				if err == nil || recordhttp.Failure(err).Code != "HTTP_RECORD_TOO_LARGE" {
					t.Error("missing size error", err)
				}
				s.drainReady()
			}
			if len(s.attempts) != 0 {
				t.Fatal("sent part of an invalid selection")
			}
			s.launchSelection(target, ids[:2])
			s.drainReady()
			if len(s.attempts) != 2 {
				t.Fatalf("expected two smaller packets, got %d", len(s.attempts))
			}
			for i, a := range s.attempts {
				var items []workflows.HTTPRecord
				if json.Unmarshal(a.body, &items) != nil || len(items) != 1 || items[0].ID != ids[i] || len(a.body) > 100_000 {
					t.Fatal("unexpected packet", i, len(a.body))
				}
			}
		})
	}
}

func TestWorkflowAndOutgoingHTTPBatchRetry(t *testing.T) {
	for _, target := range []string{"step", "hook"} {
		t.Run(target, func(t *testing.T) {
			s := pacedRequests(t)
			ids := s.notes(21)
			s.selectionAction(target, "name", `"batchSize":10,`+limitedRequest+",")
			// A different workflow already holds the first slot at this URL.
			s.publishRequest()
			s.start()
			s.drainReady()
			if len(s.attempts) != 1 {
				t.Fatal("expected an occupied slot")
			}
			s.attempts = nil
			s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
				switch len(s.attempts) {
				case 2:
					return workflows.HTTPResponse{}, context.DeadlineExceeded
				case 3:
					return workflows.HTTPResponse{Status: 429, RetryAfter: "45"}, nil
				}
				return workflows.HTTPResponse{Status: 200 + len(s.attempts)}, nil
			}
			run := s.launchSelection(target, ids)
			s.drainReady()
			for i, seconds := range []int{30, 30, 30, 45, 30} {
				s.advance(time.Duration(seconds)*time.Second - time.Microsecond)
				if len(s.attempts) != i {
					t.Fatal("sent before next slot", i, len(s.attempts))
				}
				s.advance(time.Microsecond)
				if len(s.attempts) != i+1 {
					t.Fatal("expected one attempt per slot", i, len(s.attempts))
				}
				got := s.attempts[i]
				var items []workflows.HTTPRecord
				first := []int{0, 10, 10, 10, 20}[i]
				if json.Unmarshal(got.body, &items) != nil || len(items) != min(10, len(ids)-first) || items[0].ID != ids[first] {
					t.Fatal("unexpected batch", i)
				}
				if i == 2 || i == 3 {
					original := s.attempts[1]
					if got.id != original.id || !bytes.Equal(got.body, original.body) {
						t.Fatal("retry changed the key or request", i)
					}
					if target == "hook" && (got.retry == nil || *got.retry != i-1) {
						t.Fatal("retry counter", i)
					}
				}
			}
			if s.attempts[0].id == s.attempts[1].id || s.attempts[4].id == s.attempts[1].id {
				t.Fatal("different batches reused an identity")
			}
			if target == "step" {
				result := s.run(run)
				if result.Status != "completed" || fmt.Sprint(result.Result) != "205" {
					t.Fatal("last response", result)
				}
			}
			s.advance(time.Hour)
			if len(s.attempts) != 5 {
				t.Fatal("an acknowledged batch was repeated")
			}
		})
	}
}

func TestWorkflowAndOutgoingHTTPBatchChanged(t *testing.T) {
	for _, target := range []string{"step", "hook"} {
		t.Run(target, func(t *testing.T) {
			s := pacedRequests(t)
			ids := s.notes(4)
			key := s.selectionAction(target, "name", `"batchSize":2,`)
			run := s.launchSelection(target, ids)
			if target == "step" {
				s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
					if len(s.attempts) == 2 {
						return workflows.HTTPResponse{}, context.DeadlineExceeded
					}
					return workflows.HTTPResponse{Status: 202}, nil
				}
				s.drainReady()
			} else {
				s.finishDelivery(s.claimDelivery())
				// Lose the worker after the second send, before it commits the response.
				lost := s.claimDelivery()
				if step, err := s.RunOutgoing(t.Context(), lost); err != nil || !step.Done || step.Committed {
					t.Fatal("expected a pending acknowledgment", err)
				}
				if _, err := s.pool.Exec(t.Context(), `UPDATE mpcrm_jobs.jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`, lost.ID); err != nil {
					t.Fatal(err)
				}
			}
			if len(s.attempts) != 2 {
				t.Fatal("expected two initial attempts")
			}
			if _, err := s.Update(t.Context(), s.admin, "Note", ids[3], records.Change{Version: 1, Values: map[string]any{"name": "Edited while retrying"}}); err != nil {
				t.Fatal(err)
			}
			s.advance(30 * time.Second)
			if len(s.attempts) != 2 {
				t.Fatal("sent changed data under an existing key")
			}
			if target == "step" {
				state := s.run(run)
				if state.Status != "failed" || state.History[len(state.History)-1].Status != "httpBatchChanged" {
					t.Fatal(state)
				}
			} else {
				history, err := s.OutgoingHistory(t.Context(), s.admin, key)
				if err != nil || len(history) != 2 || history[0].State != "httpBatchChanged" || history[1].State != "delivered" {
					t.Fatal(history, err)
				}
			}
		})
	}
}

func TestWorkflowAndOutgoingHTTPBatchIsolation(t *testing.T) {
	for _, target := range []string{"step", "hook"} {
		t.Run(target, func(t *testing.T) {
			s := pacedRequests(t)
			ids := s.notes(4)
			s.selectionAction(target, "name", `"batchSize":10,`)
			first, second := []string{ids[3], ids[1]}, []string{ids[2], ids[0]}
			s.launchSelection(target, first)
			s.launchSelection(target, second)
			if target == "step" {
				s.publish("automatic", `{"label":"Created","object":"Note","scope":"record","trigger":{"events":["create"]},"start":"notify","nodes":{
 "notify":{"kind":"http","http":{"origin":"https://receiver.example.test","method":"POST","url":{"literal":"/private-path"},"batchSize":10,"bodyMode":"record"},"next":"done"},
 "done":{"kind":"end"}}}`)
			} else {
				s.createRule(strings.Replace(outgoingInput, `"method"`, `"batchSize":10,"method"`, 1))
			}
			events := s.notes(2)
			s.drainReady()
			expected := map[string][]string{first[0]: first, second[0]: second, events[0]: events[:1], events[1]: events[1:]}
			for _, attempt := range s.attempts {
				var items []workflows.HTTPRecord
				if json.Unmarshal(attempt.body, &items) != nil || len(items) == 0 {
					t.Fatal("expected a nonempty array")
				}
				want := expected[items[0].ID]
				if len(items) != len(want) {
					t.Fatal("mixed or repeated launches")
				}
				for i, record := range items {
					if record.ID != want[i] {
						t.Fatal("selection order changed")
					}
				}
				delete(expected, items[0].ID)
			}
			if len(expected) > 0 {
				t.Fatal("missing deliveries", len(expected))
			}
		})
	}
}

func TestWorkflowAndOutgoingHTTPBatchLosesMember(t *testing.T) {
	for _, target := range []string{"step", "hook"} {
		t.Run(target, func(t *testing.T) {
			s := pacedRequests(t)
			ids := s.notes(2)
			rule := s.selectionAction(target, "name", `"batchSize":10,`)
			s.reply = func(httpAttempt) (workflows.HTTPResponse, error) {
				return workflows.HTTPResponse{}, context.DeadlineExceeded
			}
			run := s.launchSelection(target, ids)
			s.drainReady()
			if len(s.attempts) != 1 {
				t.Fatal("expected one attempted batch")
			}
			if err := s.Delete(t.Context(), s.admin, "Note", ids[1], 1); err != nil {
				t.Fatal(err)
			}
			s.advance(15 * time.Second)
			if len(s.attempts) != 1 {
				t.Fatal("retried a partial or inaccessible selection")
			}
			if target == "step" {
				if s.run(run).Status != "failed" {
					t.Fatal("missing member did not stop the step")
				}
			} else if history, err := s.OutgoingHistory(t.Context(), s.admin, rule); err != nil || len(history) != 1 || history[0].State != "skipped" {
				t.Fatal("missing member did not skip the delivery", history, err)
			}
		})
	}
}
