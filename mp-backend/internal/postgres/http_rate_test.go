package postgres

import (
	"context"
	"crypto/rand"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestOutgoingHTTPRateSettings(t *testing.T) {
	f := workflowDB(t)
	h := outgoingServer(t, f, func(context.Context, string, workflows.HTTPPayload) (workflows.HTTPResponse, error) {
		t.Fatal("editing a rate limit sent a request")
		return workflows.HTTPResponse{}, nil
	})
	for _, rate := range []string{`{"requests":0,"period":"minute"}`, `{"requests":1,"period":"day"}`, `{"requests":1.5,"period":"hour"}`, `{}`} {
		input := strings.Replace(outgoingInput, `"method"`, `"rateLimit":`+rate+`,"method"`, 1)
		if status, _, err := h.execute(t, "POST", outgoingPath, input, ""); err == nil && status == 201 {
			t.Fatal("invalid rate accepted", rate)
		}
	}
	for _, period := range []string{"second", "minute", "hour"} {
		rate := `"rateLimit":{"requests":2,"period":"` + period + `"}`
		input := strings.Replace(twoDestinations(), `"method"`, rate+`,"method"`, 1)
		code, body, err := h.execute(t, "POST", outgoingPath, input, "")
		if err != nil || code != 201 || !strings.Contains(body, rate) || strings.Contains(body, "private-path") || strings.Contains(body, "/extra") {
			t.Fatal("rate setting or private address", period, code, err)
		}
	}
}

type httpAttempt struct {
	body        []byte
	id, address string
	retry       *int
	at          time.Time
}

type pacingScenario struct {
	*outgoingScenario
	now      time.Time
	mu       sync.Mutex
	attempts []httpAttempt
	reply    func(httpAttempt) (workflows.HTTPResponse, error)
}

func pacedRequests(t *testing.T) *pacingScenario {
	return paceFixture(workflowDB(t))
}

func paceFixture(f *workflowFixture) *pacingScenario {
	t := f.T
	s := &pacingScenario{outgoingScenario: &outgoingScenario{workflowFixture: f}, now: time.Now().UTC().Truncate(time.Second).Add(time.Hour)}
	s.server = outgoingServer(t, f, func(_ context.Context, id string, p workflows.HTTPPayload) (workflows.HTTPResponse, error) {
		s.mu.Lock()
		defer s.mu.Unlock()
		a := httpAttempt{p.Body, id, p.URL, p.RetryCount, s.now}
		s.attempts = append(s.attempts, a)
		if s.reply != nil {
			return s.reply(a)
		}
		return workflows.HTTPResponse{Status: 204}, nil
	})
	f.httpClock = func(*recordTx) (time.Time, error) { return s.now, nil }
	return s
}

func (s *pacingScenario) process(job jobs.Job) error {
	ctx := s.Context()
	if job.Kind == workflows.JobKind {
		step, err := s.RunWorkflow(ctx, job)
		if err == nil && !step.Committed {
			return errors.New("unfinished workflow checkpoint")
		}
		return err
	}
	step, err := s.RunOutgoing(ctx, job)
	if err != nil || step.Committed {
		return err
	}
	return s.queue.Finish(ctx, job, step)
}

func (s *pacingScenario) drainReady() {
	s.Helper()
	for range 32 {
		job, err := s.queue.Claim(s.Context(), []string{integrations.OutgoingKind, workflows.JobKind}, time.Minute)
		if errors.Is(err, jobs.ErrEmpty) {
			return
		}
		if err != nil {
			s.Fatal(err)
		}
		if err = s.process(job); err != nil {
			s.Fatal(err)
		}
	}
	s.Fatal("work did not yield the queue")
}

func (s *pacingScenario) advance(by time.Duration) {
	s.Helper()
	s.now = s.now.Add(by)
	// Release only jobs whose scheduled instant has passed on the controlled clock.
	if _, err := s.pool.Exec(s.Context(), `UPDATE mpcrm_jobs.jobs SET due=statement_timestamp() WHERE state='queued' AND due<=$1`, s.now); err != nil {
		s.Fatal(err)
	}
	s.drainReady()
}

const limitedRequest = `"rateLimit":{"requests":2,"period":"minute"}`

func (s *pacingScenario) start() string {
	s.Helper()
	receipt, err := s.StartWorkflow(s.Context(), s.admin, "send", "run", workflows.Input{}, records.NewID())
	if err != nil {
		s.Fatal(err)
	}
	return receipt.ID
}

func (s *pacingScenario) publishRequest() {
	s.Helper()
	s.publish("send", `{"label":"Send","object":"Note","scope":"object","placements":["button"],"start":"request","nodes":{
 "request":{"kind":"http","http":{"origin":"https://receiver.example.test","method":"POST","url":{"literal":"https://receiver.example.test/private-path"},`+limitedRequest+`},"next":"end"},
 "end":{"kind":"end"}}}`)
}

func TestWorkflowAndOutgoingShareAddressQuota(t *testing.T) {
	s := pacedRequests(t)
	s.createRule(strings.Replace(twoDestinations(), `"method"`, limitedRequest+`,"method"`, 1))
	s.publishRequest()
	fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order"})
	runs := []string{s.start(), s.start()}
	var workers sync.WaitGroup
	for _, kind := range []string{integrations.OutgoingKind, workflows.JobKind, workflows.JobKind} {
		job, err := s.queue.Claim(t.Context(), []string{kind}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		workers.Go(func() {
			if err := s.process(job); err != nil {
				t.Error(err)
			}
		})
	}
	workers.Wait()
	s.drainReady()
	if len(s.attempts) != 2 || !strings.HasSuffix(s.attempts[0].address, "/private-path") || !strings.HasSuffix(s.attempts[1].address, "/extra") {
		t.Fatal("same URL was sent twice or the other URL stalled", s.attempts)
	}
	s.advance(30*time.Second - time.Microsecond)
	if len(s.attempts) != 2 {
		t.Fatal("sent before the slot", s.attempts)
	}
	s.advance(time.Microsecond)
	if len(s.attempts) != 3 {
		t.Fatal("slot did not release exactly one delivery", s.attempts)
	}
	s.advance(30 * time.Second)
	if len(s.attempts) != 4 || s.attempts[3].at.Sub(s.attempts[2].at) != 30*time.Second {
		t.Fatal(s.attempts)
	}
	for _, id := range runs {
		if run := s.run(id); run.Status != "completed" {
			t.Fatal(run)
		}
	}
}

func TestOutgoingAndWorkflowRetryAfter(t *testing.T) {
	for _, source := range []string{"workflow", "webhook"} {
		t.Run(source, func(t *testing.T) {
			s := pacedRequests(t)
			s.publishRequest()
			rule := s.createRule(strings.Replace(twoDestinations(), `"method"`, limitedRequest+`,"method"`, 1))
			var main []httpAttempt
			s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
				if strings.HasSuffix(a.address, "/private-path") {
					main = append(main, a)
					switch len(main) {
					case 1:
						return workflows.HTTPResponse{Status: 429, RetryAfter: "3700"}, nil
					case 2:
						return workflows.HTTPResponse{Status: 429, RetryAfter: a.at.Add(47 * time.Second).Format(http.TimeFormat)}, nil
					case 3:
						return workflows.HTTPResponse{Status: 429, RetryAfter: "1"}, nil
					}
				}
				return workflows.HTTPResponse{Status: 204}, nil
			}
			create := func() { fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order"}) }
			var run string
			if source == "workflow" {
				run = s.start()
			} else {
				create()
			}
			s.drainReady()
			if source == "workflow" {
				create()
			} else {
				run = s.start()
			}
			s.drainReady()
			if len(main) != 1 || len(s.attempts) != 2 {
				t.Fatal("one paused recipient blocked another or accepted another request", s.attempts)
			}
			for i, delay := range []time.Duration{3700 * time.Second, 47 * time.Second, 30 * time.Second, 30 * time.Second} {
				s.advance(delay - time.Microsecond)
				if len(main) != i+1 {
					t.Fatal("early retry", main)
				}
				s.advance(time.Microsecond)
				if len(main) != i+2 || main[i+1].at.Sub(main[i].at) != delay {
					t.Fatal("expected one request after the pause", delay, main)
				}
			}
			for i := 1; i <= 3; i++ {
				if main[i].id != main[0].id {
					t.Fatal("delivery changed across quota retries", main)
				}
			}
			if main[4].id == main[0].id || s.run(run).Status != "completed" {
				t.Fatal(main, s.run(run))
			}
			history, err := s.OutgoingHistory(t.Context(), s.admin, rule.ID)
			if err != nil || len(history) != 2 || history[0].State != "delivered" || history[1].State != "delivered" {
				t.Fatal("quota consumed failure budget", history, err)
			}
		})
	}
}

func TestWorkflowSignedHTTPQuota(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	key, err := r.service.Accounts().IssueRecordKey(ctx, admin, "Client", []string{iam.RecordReadScope})
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "View", "key": "viewer", "users": []any{map[string]any{"id": key.UserID}}})
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "read_feed", Scope: "all"},
	}}); err != nil {
		t.Fatal(err)
	}
	q, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	s := paceFixture(&workflowFixture{t, r.RecordRepository, pool, admin, q})
	var master [32]byte
	rand.Read(master[:])
	var signed []string
	hooks, err := integrations.NewOutbound(r, master[:], func(_ context.Context, endpoint, id string, _, _ []byte, _ map[string]string) (int, error) {
		signed = append(signed, id)
		if len(signed) == 1 {
			return 429, &workflows.HTTPThrottle{RetryAfter: "80"}
		}
		return 204, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	issued, err := hooks.Subscribe(ctx, admin, integrations.Subscribe{KeyID: key.ID, Object: "Note", Actions: []string{"update"}, Endpoint: "https://receiver.example.test/private-path"})
	if err != nil {
		t.Fatal(err)
	}
	s.RecordRepository = s.WithWorkflowTransport(hooks)
	s.publish("send", `{"label":"Send","object":"Note","scope":"object","placements":["button"],"start":"request","nodes":{
 "request":{"kind":"http","destination":"`+issued.ID+`","http":{`+limitedRequest+`},"next":"end"},
 "end":{"kind":"end"}}}`)
	s.createRule(outgoingInput)
	run := s.start()
	s.drainReady()
	fCreate(t, s.RecordRepository, admin, "Note", map[string]any{"name": "Order"})
	s.drainReady()
	s.advance(79 * time.Second)
	if len(signed) != 1 || len(s.attempts) != 0 {
		t.Fatal("signed pause was lost", signed, s.attempts)
	}
	s.advance(time.Second)
	if len(signed) != 2 || signed[0] != signed[1] || s.run(run).Status != "completed" || len(s.attempts) != 0 {
		t.Fatal(s.run(run), signed, s.attempts)
	}
	s.advance(30 * time.Second)
	if len(s.attempts) != 1 {
		t.Fatal(s.attempts)
	}
}

func TestOutgoingQuotaCleanupKeepsActivePause(t *testing.T) {
	s := pacedRequests(t)
	// The first URL has an expired local reservation. The second is still paused.
	s.now = time.Now().UTC().Add(-time.Minute)
	s.createRule(strings.Replace(twoDestinations(), `"method"`, limitedRequest+`,"method"`, 1))
	s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
		if strings.HasSuffix(a.address, "/extra") {
			return workflows.HTTPResponse{Status: 429, RetryAfter: "3600"}, nil
		}
		return workflows.HTTPResponse{Status: 204}, nil
	}
	fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order"})
	s.drainReady()
	repo := s.WithDraftExpiry(func(context.Context, string, records.Ref) (time.Time, error) { return time.Time{}, nil })
	job := jobs.Job{Group: bulk.Group, Kind: ReservationCleanupKind, ScheduleID: reservationCleanupSchedule}
	for _, want := range []int64{1, 0} {
		step, err := repo.RunReservationCleanup(t.Context(), job)
		if err != nil || !step.Done || step.Processed != want {
			t.Fatal(step, err)
		}
	}
	s.now = s.now.Add(time.Minute)
	fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "More"})
	s.drainReady()
	if len(s.attempts) != 3 || !strings.HasSuffix(s.attempts[2].address, "/private-path") {
		t.Fatal(s.attempts)
	}
}

func TestOutgoingHTTPReplacementDuringPause(t *testing.T) {
	s := pacedRequests(t)
	rule := s.createRule(outgoingInput)
	s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
		if strings.HasSuffix(a.address, "/private-path") {
			return workflows.HTTPResponse{Status: 429, RetryAfter: "invalid"}, nil
		}
		return workflows.HTTPResponse{Status: 204}, nil
	}
	create := func() {
		fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order"})
		s.drainReady()
	}
	create()
	s.advance(time.Second - time.Microsecond)
	if len(s.attempts) != 1 {
		t.Fatal("retried invalid deadline without waiting", s.attempts)
	}
	s.advance(time.Microsecond)
	if len(s.attempts) != 2 || s.attempts[0].id != s.attempts[1].id {
		t.Fatal("lost paused delivery", s.attempts)
	}
	update := strings.Replace(outgoingInput, "/private-path", "/replacement", 1)
	code, _, err := s.server.execute(t, "PUT", outgoingPath+"/"+rule.ID, `{"revision":1,`+update[1:], "")
	if err != nil || code != 200 {
		t.Fatal(code, err)
	}
	create()
	create()
	s.advance(time.Second)
	if len(s.attempts) != 4 || !strings.HasSuffix(s.attempts[2].address, "/replacement") || s.attempts[2].address != s.attempts[3].address {
		t.Fatal("new URL inherited a pause, limit or delivery", s.attempts)
	}
}

func TestWorkflowHTTPRetrySharesQuotaAfterRestart(t *testing.T) {
	s := pacedRequests(t)
	s.publishRequest()
	s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
		if len(s.attempts) == 1 {
			return workflows.HTTPResponse{}, context.DeadlineExceeded
		}
		return workflows.HTTPResponse{Status: 204}, nil
	}
	run := s.start()
	s.drainReady()
	repo := (&Service{sessionPool: s.pool}).Records(s.snapshot).WithWorkflowRequests(s.workflowRequests)
	repo.httpClock = s.httpClock
	s.RecordRepository = repo
	s.advance(2 * time.Second)
	if len(s.attempts) != 1 || s.run(run).Status != "waiting" {
		t.Fatal("retried before the reserved slot", s.attempts)
	}
	s.advance(28 * time.Second)
	if len(s.attempts) != 2 || s.attempts[0].id != s.attempts[1].id || s.run(run).Status != "completed" {
		t.Fatal(s.attempts, s.run(run))
	}
}
