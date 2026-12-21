package postgres

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestOutgoingRecoverySchedule(t *testing.T) {
	s := pacedRequests(t)
	rule := s.createRule(twoDestinations())
	start := s.now
	var probes []httpAttempt
	s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
		if strings.HasSuffix(a.address, "/extra") {
			probes = append(probes, a)
			return workflows.HTTPResponse{Status: 404}, nil
		}
		return workflows.HTTPResponse{Status: 200}, nil
	}
	create := func() {
		fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order"})
		s.drainReady()
	}
	create()
	create()
	if len(probes) != 1 || len(s.attempts) != 3 || probes[0].at != start {
		t.Fatal("a failed address blocked its peer or sent the backlog", s.attempts)
	}
	for i, seconds := range []int{10, 30, 60, 120, 300, 600, 1200, 2400, 3600} {
		when := start.Add(time.Duration(seconds) * time.Second)
		s.advance(when.Sub(s.now) - time.Microsecond)
		create()
		if len(probes) != i+1 || len(s.attempts) != 2*i+4 {
			t.Fatal("backlog escaped before scheduled probe", seconds, s.attempts)
		}
		current, err := s.Outgoing(t.Context(), s.admin, rule.ID)
		if err != nil || !current.Active || !current.Additional.Active {
			t.Fatal("premature disable", seconds, err)
		}
		if i == 4 {
			service := &Service{sessionPool: s.pool}
			repo := service.Records(s.snapshot).WithOutgoingRules(s.outgoing).WithWorkflowRequests(s.workflowRequests)
			repo.httpClock = s.httpClock
			s.RecordRepository = repo
			s.queue, err = service.OpenJobs(t.Context())
			if err != nil {
				t.Fatal(err)
			}
		}
		s.advance(time.Microsecond)
		if len(probes) != i+2 || probes[i+1].id != probes[0].id || !probes[i+1].at.Equal(when) {
			t.Fatal("wrong retry", seconds, probes)
		}
	}
	current, err := s.Outgoing(t.Context(), s.admin, rule.ID)
	if err != nil || !current.Active || current.PrimaryDisabled || current.Additional.Active || current.Revision != 2 {
		t.Fatal("expected only the failed address to switch off", err)
	}
	create()
	for i, a := range probes {
		if a.retry == nil || *a.retry != i {
			t.Fatal("wrong retry header", i)
		}
	}
	if len(probes) != 10 || len(s.attempts) != 22 {
		t.Fatal("wrong recipients after disable", s.attempts)
	}
}

func TestOutgoingRecoveryPacesEventsFromSecondOutage(t *testing.T) {
	s := pacedRequests(t)
	s.createRule(outgoingInput)
	s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
		if len(s.attempts) == 1 || len(s.attempts) == 3 {
			return workflows.HTTPResponse{Status: 503}, nil
		}
		return workflows.HTTPResponse{Status: 204}, nil
	}
	s.notes(2)
	s.drainReady()
	s.advance(10 * time.Second) // First probe succeeds.
	s.advance(time.Second)      // Next delivery fails during the drain.
	s.notes(2)
	// The HTTP fixture advances its own clock. Put the two new enqueue
	// timestamps on that same clock, between the two successful probes.
	tag, err := s.pool.Exec(t.Context(), `UPDATE mpcrm_jobs.jobs SET created_at=$1
		WHERE state='queued' AND kind=$2 AND checkpoint IS NULL`, s.now, integrations.OutgoingKind)
	if err != nil || tag.RowsAffected() != 2 {
		t.Fatal("second backlog", err)
	}
	s.advance(10 * time.Second)
	if len(s.attempts) != 4 {
		t.Fatal("second probe released later requests together", len(s.attempts))
	}
	for count := 5; count <= 6; count++ {
		s.advance(time.Second)
		if len(s.attempts) != count {
			t.Fatal("expected a single delivery", count, len(s.attempts))
		}
	}
}

func TestOutgoingRecoverySkipsChangedBatchWithoutResettingOutage(t *testing.T) {
	s := pacedRequests(t)
	ids := s.notes(4)
	ruleID := s.selectionAction("hook", "name", `"batchSize":2,`)
	s.launchSelection("hook", ids)
	s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
		return workflows.HTTPResponse{Status: 503}, nil
	}
	s.drainReady()
	s.advance(40 * time.Minute)
	if _, err := s.Update(t.Context(), s.admin, "Note", ids[0], records.Change{
		Version: 1, Values: map[string]any{"name": "Edited during outage"},
	}); err != nil {
		t.Fatal(err)
	}
	s.advance(20 * time.Minute)
	if len(s.attempts) != 3 || s.attempts[0].id != s.attempts[1].id ||
		s.attempts[2].id == s.attempts[0].id || *s.attempts[2].retry != 0 ||
		!bytes.Contains(s.attempts[2].body, []byte(ids[2])) {
		t.Fatal("expected a probe with the second batch and its own identity", s.attempts)
	}
	rule, err := s.Outgoing(t.Context(), s.admin, ruleID)
	if err != nil || rule.Active || !rule.PrimaryDisabled {
		t.Fatal("changed batch reset the one-hour outage", err)
	}
}

func TestOutgoingRecoveryPacesPastInaccessibleRecord(t *testing.T) {
	s := pacedRequests(t)
	ids := s.notes(4)
	s.selectionAction("hook", "name", `"batchSize":1,`)
	s.launchSelection("hook", ids)
	s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
		return workflows.HTTPResponse{Status: 503}, nil
	}
	s.drainReady()
	if err := s.Delete(t.Context(), s.admin, "Note", ids[1], 1); err != nil {
		t.Fatal(err)
	}
	s.reply = nil
	s.advance(10 * time.Second)
	for _, index := range []int{2, 3} {
		s.advance(time.Second)
		if len(s.attempts) != index+1 || !bytes.Contains(s.attempts[index].body, []byte(ids[index])) {
			t.Fatal("skipped record broke the recovery pace", index, s.attempts)
		}
	}
}

func TestOutgoingRecoveryAfterQuota(t *testing.T) {
	s := pacedRequests(t)
	rule := s.createRule(outgoingInput)
	s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
		switch len(s.attempts) {
		case 1:
			return workflows.HTTPResponse{Status: 503, RetryAfter: "15"}, nil
		case 2:
			return workflows.HTTPResponse{Status: 429, RetryAfter: "3700"}, nil
		case 3:
			return workflows.HTTPResponse{}, context.DeadlineExceeded
		}
		return workflows.HTTPResponse{Status: 204}, nil
	}
	for range 3 {
		fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order"})
	}
	s.drainReady()
	for i, delay := range []time.Duration{15 * time.Second, 3700 * time.Second, 15 * time.Second, time.Second, time.Second} {
		s.advance(delay - time.Microsecond)
		if len(s.attempts) != i+1 {
			t.Fatal("unexpected early send", i, s.attempts)
		}
		s.advance(time.Microsecond)
		if len(s.attempts) != i+2 {
			t.Fatal("expected a single attempt", i, s.attempts)
		}
	}
	for i, a := range s.attempts {
		if (a.id == s.attempts[0].id) != (i < 4) {
			t.Fatal("delivery identity", s.attempts)
		}
	}
	current, err := s.Outgoing(t.Context(), s.admin, rule.ID)
	if err != nil || !current.Active || current.PrimaryDisabled || current.Revision != 1 {
		t.Fatal("quota consumed time unavailable", err)
	}
}

func TestOutgoingLastAddressAlertsAdministrators(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	peer := discussionMember(t, repo, admin, "second@example.com")
	member := discussionMember(t, repo, admin, "member@example.com")
	setTestAdministrator(t, repo, admin, peer, true)
	queue, err := repo.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	s := paceFixture(&workflowFixture{t, repo.RecordRepository, pool, admin, queue})
	rule := s.createRule(twoDestinations())
	s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
		return workflows.HTTPResponse{Status: 503, Body: "private-response"}, nil
	}
	var output bytes.Buffer
	before := log.Writer()
	log.SetOutput(&output)
	defer log.SetOutput(before)
	for range 2 {
		fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order"})
	}
	s.drainReady()
	notices := func(who iam.Principal, count int) []records.Notification {
		t.Helper()
		got, err := s.Notifications(ctx, who, "", "", 20)
		if err != nil || len(got.Items) != count || got.Unread != int64(count) {
			t.Fatal("inbox", got, err)
		}
		if count > 0 {
			data, err := json.Marshal(got)
			if err != nil || !bytes.Contains(data, []byte(rule.ID)) || got.Items[0].Category != "webhook_disabled" || bytes.Contains(data, []byte("private-")) {
				t.Fatal("unexpected notice", string(data), err)
			}
		}
		return got.Items
	}
	notices(admin, 0)
	s.advance(time.Hour)
	current, err := s.Outgoing(ctx, admin, rule.ID)
	if err != nil || current.Active || !current.PrimaryDisabled || current.Additional.Active {
		t.Fatal("last destination did not stop the rule", err)
	}
	if tasks, err := s.List(ctx, admin, "Task", records.ListOptions{Limit: 1}); err != nil || len(tasks) != 0 {
		t.Fatal("unexpected task", err)
	}
	first := notices(admin, 1)[0]
	second := notices(peer, 1)[0]
	notices(member, 0)
	if strings.Count(output.String(), rule.ID) != 1 || !strings.Contains(output.String(), "ERROR") || strings.Contains(output.String(), "private-") {
		t.Fatal("unsafe or missing error log", output.String())
	}
	if err := s.ReadAllNotifications(ctx, admin, "webhook_disabled"); err != nil {
		t.Fatal(err)
	}
	inbox, err := s.Notifications(ctx, admin, "webhook_disabled", "", 10)
	if err != nil || len(inbox.Items) != 1 || inbox.Items[0].ID != first.ID || inbox.Unread != 0 {
		t.Fatal(inbox, err)
	}
	if err := s.AcknowledgeNotification(ctx, admin, first.ID, true); err != nil {
		t.Fatal(err)
	}
	notices(admin, 0)
	setTestAdministrator(t, repo, admin, peer, false)
	notices(peer, 0)
	if err := s.AcknowledgeNotification(ctx, peer, second.ID, true); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("demoted administrator retained access", err)
	}
}

func TestOutgoingRecoverAddressStartsWithNewEvents(t *testing.T) {
	s := pacedRequests(t)
	rule := s.createRule(outgoingInput)
	s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) { return workflows.HTTPResponse{Status: 503}, nil }
	create := func() {
		fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order"})
		s.drainReady()
	}
	create()
	create()
	s.advance(time.Hour)
	create()
	if len(s.attempts) != 2 {
		t.Fatal("delivery after disable", s.attempts)
	}
	path := outgoingPath + "/" + rule.ID
	for _, body := range []string{`{"revision":2,"recover":"additional","active":true}`, `{"revision":2,"recover":"primary"}`, `{"revision":1,"recover":"primary","active":true}`} {
		if _, _, err := s.server.execute(t, "PATCH", path, body, ""); err == nil {
			t.Fatal("invalid recovery accepted", body)
		}
	}
	status, data, err := s.server.execute(t, "PATCH", path, `{"revision":2,"recover":"primary","active":true}`, "")
	var restored integrations.OutgoingRule
	if err != nil || status != 200 || json.Unmarshal([]byte(data), &restored) != nil || restored.Revision != 3 || !restored.Active || restored.PrimaryDisabled || !restored.KeepURL || strings.Contains(data, "private-") {
		t.Fatal("manual recovery failed", status, err)
	}
	s.reply = nil
	s.advance(2 * time.Hour)
	if len(s.attempts) != 2 {
		t.Fatal("resent old events", s.attempts)
	}
	create()
	if len(s.attempts) != 3 || s.attempts[2].id == s.attempts[0].id || s.attempts[2].retry == nil || *s.attempts[2].retry != 0 {
		t.Fatal("new event after recovery", s.attempts)
	}
}

func TestOutgoingHistoryKeepsProbeVisible(t *testing.T) {
	s := pacedRequests(t)
	rule := s.createRule(outgoingInput)
	s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
		if len(s.attempts) == 1 {
			return workflows.HTTPResponse{Status: 429, RetryAfter: "15"}, nil
		}
		return workflows.HTTPResponse{Status: 503, Body: "private-text"}, nil
	}
	fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order"})
	s.drainReady()
	for range 51 {
		fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Other"})
	}
	for _, state := range []string{"waiting", "retrying"} {
		status, body, err := s.server.execute(t, "GET", outgoingPath+"/"+rule.ID+"/history", "", "")
		var response struct {
			Items []struct {
				ID, State string
				NextAt    time.Time
				Attempts  []struct {
					At                 time.Time
					RetryCount, Status int
				}
			}
		}
		if status != 200 || err != nil || json.Unmarshal([]byte(body), &response) != nil || len(response.Items) != 50 || strings.Contains(body, "private-") {
			t.Fatal("invalid history", status, err)
		}
		found := false
		for _, item := range response.Items {
			if item.ID != s.attempts[0].id {
				continue
			}
			found = true
			if item.State != state || len(item.Attempts) != len(s.attempts) || !item.NextAt.After(s.now) {
				t.Fatal("history lost the retry schedule", item)
			}
			for i, attempt := range item.Attempts {
				if !attempt.At.Equal(s.attempts[i].at) || attempt.RetryCount != i || attempt.Status != []int{429, 503}[i] {
					t.Fatal(item)
				}
			}
		}
		if !found {
			t.Fatal("backlog hid the waiting delivery")
		}
		if state == "waiting" {
			s.advance(15 * time.Second)
		}
	}
}

func TestOutgoingReplacedDuringLocalQuotaWait(t *testing.T) {
	s := pacedRequests(t)
	rule := s.createRule(strings.Replace(outgoingInput, `"method"`, limitedRequest+`,"method"`, 1))
	create := func() { fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order"}) }
	create()
	s.drainReady()
	create()
	job := s.claimDelivery()
	step, err := s.RunOutgoing(t.Context(), job)
	if err != nil || step.Done || step.NotBefore.IsZero() {
		t.Fatal("missing wait", err)
	}
	update := strings.Replace(outgoingInput, "/private-path", "/replacement", 1)
	status, _, err := s.server.execute(t, "PUT", outgoingPath+"/"+rule.ID, `{"revision":1,`+update[1:], "")
	if status != 200 || err != nil {
		t.Fatal(status, err)
	}
	if !step.Committed {
		if err := s.queue.Finish(t.Context(), job, step); err != nil {
			t.Fatal(err)
		}
	}
	create()
	s.drainReady()
	if len(s.attempts) != 2 || !strings.HasSuffix(s.attempts[1].address, "/replacement") {
		t.Fatal("replaced recipient blocked by stale wait", s.attempts)
	}
	s.advance(time.Hour)
	if len(s.attempts) != 2 {
		t.Fatal("replayed old address", s.attempts)
	}
}

func TestOutgoingStaleFailureCannotDisableReplacement(t *testing.T) {
	s := pacedRequests(t)
	rule := s.createRule(outgoingInput)
	s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
		if len(s.attempts) == 2 {
			update := strings.Replace(outgoingInput, "/private-path", "/replacement", 1)
			status, _, err := s.server.execute(t, "PUT", outgoingPath+"/"+rule.ID, `{"revision":1,`+update[1:], "")
			if err != nil || status != 200 {
				t.Fatal("edit during probe", err)
			}
		}
		return workflows.HTTPResponse{Status: 503}, nil
	}
	create := func() {
		fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order"})
		s.drainReady()
	}
	create()
	s.advance(time.Hour)
	s.reply = nil
	create()
	if len(s.attempts) != 3 || !strings.HasSuffix(s.attempts[2].address, "/replacement") {
		t.Fatal("old failure affected new URL", s.attempts)
	}
	inbox, err := s.Notifications(t.Context(), s.admin, "webhook_disabled", "", 10)
	if err != nil || inbox.Unread != 0 {
		t.Fatal("stale disable notification", inbox, err)
	}
}

func TestOutgoingRecoveryAfterLostResponse(t *testing.T) {
	ctx := t.Context()
	s := pacedRequests(t)
	s.createRule(outgoingInput)
	fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order"})
	lost := s.claimDelivery()
	// Simulate loss of a worker immediately after the receiver accepted
	// the request, before the worker could acknowledge the job.
	step, err := s.RunOutgoing(ctx, lost)
	if err != nil || !step.Done || step.Committed {
		t.Fatal("unexpected acknowledgment", step, err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`, lost.ID); err != nil {
		t.Fatal(err)
	}
	s.drainReady()
	if len(s.attempts) != 2 || s.attempts[1].id != lost.ID || s.attempts[1].retry == nil || *s.attempts[1].retry != 1 {
		t.Fatal("lost delivery identity", s.attempts)
	}
	if err := s.queue.Finish(ctx, lost, step); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal("stale acknowledgement accepted", err)
	}
}

func TestOutgoingActionRecovery(t *testing.T) {
	ctx := t.Context()
	s := pacedRequests(t)
	rule := s.createRule(`{"label":"Sync","active":true,"scope":"global","object":"","trigger":{},
 "parameters":{"region":{"kind":"text","required":true}},
 "additional":{"active":true,"origin":"https://receiver.example.test","url":{"literal":"/backup"}},
 "http":{"origin":"https://receiver.example.test","method":"POST","url":{"literal":"/regions"},"bodyMode":"raw","rawBody":"Sync {{input.region}}"}}`)
	edit := workflows.ActionEdit{OutgoingID: rule.ID, Settings: workflows.ActionSettings{
		Label: "Sync", Scope: "global", Placements: []string{"button", "api"}, Parameters: rule.Parameters,
	}}
	if _, err := s.SaveAction(ctx, s.admin, "sync", edit); err != nil {
		t.Fatal(err)
	}
	var main []httpAttempt
	receiver := s.workflowRequests.Send
	s.workflowRequests.Send = func(ctx context.Context, id string, p workflows.HTTPPayload) (workflows.HTTPResponse, error) {
		if string(p.Body) != "Sync north" {
			t.Fatal("lost original launch input", string(p.Body))
		}
		return receiver(ctx, id, p)
	}
	s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
		if strings.HasSuffix(a.address, "/regions") {
			main = append(main, a)
			switch len(main) {
			case 1:
				return workflows.HTTPResponse{Status: 503}, nil
			case 2:
				return workflows.HTTPResponse{Status: 429, RetryAfter: "15"}, nil
			}
		}
		return workflows.HTTPResponse{Status: 204}, nil
	}
	launch := func() workflows.Receipt {
		t.Helper()
		receipt, err := s.StartWorkflow(ctx, s.admin, "sync", "run", workflows.Input{Values: map[string]any{"region": "north"}}, "sync-north")
		if err != nil || !records.ValidID(receipt.ID) {
			t.Fatal("launch", receipt, err)
		}
		return receipt
	}
	receipt := launch()
	first := s.claimDelivery()
	var ticket outgoingTicket
	if json.Unmarshal(first.Payload, &ticket) != nil || ticket.LaunchID != receipt.ID || ticket.Source != "action" || first.ID == receipt.ID {
		t.Fatal("wrong launch or delivery identity")
	}
	if err := s.process(first); err != nil {
		t.Fatal(err)
	}
	s.drainReady()
	if len(s.attempts) != 2 || len(main) != 1 || s.attempts[1].id == first.ID || !strings.HasSuffix(s.attempts[1].address, "/backup") {
		t.Fatal("backup address blocked or duplicated", s.attempts)
	}
	for _, wait := range []time.Duration{10 * time.Second, 15 * time.Second, time.Hour} {
		if replay := launch(); replay != receipt {
			t.Fatal("replay created another launch", replay)
		}
		s.advance(wait)
	}
	if len(main) != 3 || len(s.attempts) != 4 {
		t.Fatal("wrong number of attempts", s.attempts)
	}
	for i, a := range main {
		if a.id != first.ID || a.retry == nil || *a.retry != i {
			t.Fatal("wrong action retry identity", i, a)
		}
	}
	history, err := s.OutgoingHistory(ctx, s.admin, rule.ID)
	if err != nil || len(history) != 2 || history[0].State != "delivered" || history[1].State != "delivered" {
		t.Fatal("action recovery history", history, err)
	}
}
