package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/records/identity"
	testmetadata "mpcrm/internal/testutil/metadata"
)

func jobFixture(t *testing.T) (*JobRepository, *pgxpool.Pool) {
	t.Helper()
	p := testmetadata.Database(t)
	r, err := (&Service{sessionPool: p}).OpenJobs(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	return r, p
}
func TestJobsDistributeAcrossLanesAndPreserveProgress(t *testing.T) {
	ctx := t.Context()
	r, pool := jobFixture(t)
	groups, err := r.Groups(ctx)
	if err != nil || len(groups) != 5 {
		t.Fatal(groups, err)
	}
	for _, g := range groups {
		lanes := 1
		if g.ID == "workflows" || g.ID == "webhooks" {
			lanes = 2
		}
		if !g.Enabled || g.Queues != lanes || (g.ID == "mail") != (g.Cron == "*/5 * * * *") {
			t.Fatal(g)
		}
	}
	req := jobs.Request{Group: "workflows", Kind: "flow", SubjectID: "user", DedupKey: "first", Payload: json.RawMessage(`{"x":1}`)}
	first, err := r.Enqueue(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	again, err := r.Enqueue(ctx, req)
	if err != nil || again.ID != first.ID {
		t.Fatal("dedup", again, err)
	}
	req.Payload = json.RawMessage(`{"x":2}`)
	if _, err = r.Enqueue(ctx, req); !errors.Is(err, jobs.ErrConflict) {
		t.Fatal("mismatched dedup", err)
	}
	req.DedupKey = ""
	for range 2 {
		if _, err := r.Enqueue(ctx, req); err != nil {
			t.Fatal(err)
		}
	}
	j, err := r.Claim(ctx, []string{"flow"}, time.Minute)
	if err != nil || j.ID != first.ID || j.Token == "" {
		t.Fatal("first claim", j, err)
	}
	j2, err := r.Claim(ctx, []string{"flow"}, time.Minute)
	if err != nil || j2.QueueID == j.QueueID {
		t.Fatal("second lane", j2, err)
	}
	if _, err = r.Claim(ctx, []string{"flow"}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("overflow without free queue", err)
	}
	if err = r.Finish(ctx, j, jobs.Step{Checkpoint: json.RawMessage(`{"offset":5}`), Result: json.RawMessage(`["a"]`), Processed: 5}); err != nil {
		t.Fatal(err)
	}
	j3, err := r.Claim(ctx, []string{"flow"}, time.Minute)
	if err != nil || j3.ID == j.ID {
		t.Fatal("checkpoint starved smaller item", j3, err)
	}
	if _, err = r.AddQueue(ctx, "workflows"); err != nil {
		t.Fatal(err)
	}
	resumed, err := r.Claim(ctx, []string{"flow"}, time.Minute)
	if err != nil || resumed.ID != j.ID || resumed.Processed != 5 || resumed.Attempts != 1 || string(resumed.Checkpoint) == "" {
		t.Fatal(resumed, err)
	}
	if err = r.Finish(ctx, j, jobs.Step{Done: true}); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal("stale completion", err)
	}
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET lease_until=statement_timestamp()-interval '1 second' WHERE id=$1`, resumed.ID); err != nil {
		t.Fatal(err)
	}
	restart, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	fresh, err := restart.Claim(ctx, []string{"flow"}, time.Minute)
	if err != nil || fresh.ID != j.ID || fresh.Token == resumed.Token || fresh.Attempts != 2 {
		t.Fatal("recovery", fresh, err)
	}
	if err = restart.Renew(ctx, resumed, time.Minute); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal(err)
	}
	if err = restart.Finish(ctx, fresh, jobs.Step{Done: true, Processed: 1, Result: json.RawMessage(`["b"]`)}); err != nil {
		t.Fatal(err)
	}
	pages, err := restart.JobResult(ctx, j.ID, "user", 0, 10)
	if err != nil || len(pages) != 2 || pages[0].Number != 1 || pages[1].Number != 2 {
		t.Fatal(pages, err)
	}
	if _, err = restart.JobResult(ctx, j.ID, "other", 0, 1); !errors.Is(err, jobs.ErrNotFound) {
		t.Fatal(err)
	}
	req.DedupKey = "first"
	if next, err := r.Enqueue(ctx, req); err != nil || next.ID == j.ID {
		t.Fatal("terminal record blocked new incident", next, err)
	}
}

func TestJobsAtomicEnqueueAndSharedCronCutoff(t *testing.T) {
	ctx := t.Context()
	r, pool := jobFixture(t)
	req := jobs.Request{Group: "mail", Kind: "poll"}
	sentinel := errors.New("producer rolled back")
	err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if _, err := EnqueueJobTx(ctx, tx, req); err != nil {
			return err
		}
		return sentinel
	})
	if !errors.Is(err, sentinel) {
		t.Fatal(err)
	}
	if list, err := r.ListJobs(ctx, jobs.Filter{Group: "mail"}); err != nil || len(list) != 0 {
		t.Fatal(list, err)
	}
	if _, err = r.AddQueue(ctx, "mail"); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err = r.Enqueue(ctx, req); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = r.Claim(ctx, []string{"poll"}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("drained before group tick", err)
	}
	sched, err := r.SaveSchedule(ctx, jobs.Schedule{Group: "bulk", Kind: "report", SubjectID: "owner", Cron: "*/5 * * * *", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_jobs.groups SET next_run=statement_timestamp()-interval '2 hours' WHERE id='mail'; UPDATE mpcrm_jobs.schedules SET next_run=statement_timestamp()-interval '1 hour'`); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err = r.Tick(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = r.Enqueue(ctx, req); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		j, err := r.Claim(ctx, []string{"poll"}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if err = r.Finish(ctx, j, jobs.Step{Done: true}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = r.Claim(ctx, []string{"poll"}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("post-cutoff item ran too early", err)
	}
	runs, err := r.ListJobs(ctx, jobs.Filter{Group: "bulk"})
	if err != nil || len(runs) != 1 || runs[0].SubjectID != sched.SubjectID {
		t.Fatal(runs, err)
	}
}

func TestJobsHeartbeatAndFairDispatchWhileDomainEffectsAreLocked(t *testing.T) {
	ctx := t.Context()
	r, pool := jobFixture(t)
	all := []string{"test"}
	bulk, err := r.Enqueue(ctx, jobs.Request{Group: "bulk", Kind: "test"})
	if err != nil {
		t.Fatal(err)
	}
	j, err := r.Claim(ctx, all, time.Minute)
	if err != nil || j.ID != bulk.ID {
		t.Fatal(j, err)
	}
	effect, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer effect.Rollback(ctx)
	if err = LockJobTx(ctx, effect, j); err != nil {
		t.Fatal(err)
	}
	renew, cancel := context.WithTimeout(ctx, 300*time.Millisecond)
	err = r.Renew(renew, j, time.Minute)
	cancel()
	if err != nil {
		t.Fatal("heartbeat blocked during effects transaction", err)
	}
	for _, finish := range []bool{false, true} {
		err = pgx.BeginFunc(ctx, pool, func(probe pgx.Tx) error {
			if _, err := probe.Exec(ctx, `SET LOCAL lock_timeout='100ms'`); err != nil {
				return err
			}
			other := *r
			other.db = probe
			if finish {
				return other.Finish(ctx, j, jobs.Step{Done: true})
			}
			return other.Fail(ctx, j, 0, true, jobs.Failure{Code: "permanent_failure"})
		})
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "55P03" {
			t.Fatal("ownership changed with domain effect in flight", finish, err)
		}
	}
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`, j.ID); err != nil {
		t.Fatal(err)
	}
	wf, err := r.Enqueue(ctx, jobs.Request{Group: "workflows", Kind: "test"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_jobs.groups SET last_claim=CASE WHEN id='bulk' THEN now()-interval '2 hours' ELSE now() END`); err != nil {
		t.Fatal(err)
	}
	other, err := r.Claim(ctx, all, time.Minute)
	if err != nil || other.ID != wf.ID {
		t.Fatal("locked expired work prevented dispatch in independent group", other, err)
	}
	if err = effect.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	reclaimed, err := r.Claim(ctx, all, time.Minute)
	if err != nil || reclaimed.ID != j.ID || reclaimed.Token == j.Token {
		t.Fatal(reclaimed, err)
	}
}

func TestJobsFirstLaneIsReusedAndFailurePreservesHistory(t *testing.T) {
	ctx := t.Context()
	r, pool := jobFixture(t)
	var first string
	for range 2 {
		_, err := r.Enqueue(ctx, jobs.Request{Group: "workflows", Kind: "small"})
		if err != nil {
			t.Fatal(err)
		}
		j, err := r.Claim(ctx, []string{"small"}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if first != "" && j.QueueID != first {
			t.Fatal("overflow lane used while first lane idle")
		}
		first = j.QueueID
		if err = r.Finish(ctx, j, jobs.Step{Done: true}); err != nil {
			t.Fatal(err)
		}
	}
	req := jobs.Request{Group: "bulk", Kind: "retry"}
	_, err := r.Enqueue(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	a, err := r.Claim(ctx, []string{"retry"}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if err = r.Fail(ctx, a, time.Hour, false, jobs.Failure{Code: "handler_failed"}); err != nil {
		t.Fatal(err)
	}
	if _, err = r.Claim(ctx, []string{"retry"}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET due=now()-interval '1 second' WHERE id=$1`, a.ID); err != nil {
		t.Fatal(err)
	}
	b, err := r.Claim(ctx, []string{"retry"}, time.Minute)
	if err != nil || b.Attempts != 2 {
		t.Fatal(b, err)
	}
	if err = r.Fail(ctx, b, 0, true, jobs.Failure{Code: "retry_exhausted"}); err != nil {
		t.Fatal(err)
	}
	got, err := r.GetJob(ctx, a.ID)
	if err != nil || got.State != "failed" || got.LastError != "retry_exhausted" || got.LastFailureAt == nil {
		t.Fatal(got, err)
	}
	st, err := r.Statistics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range st {
		if g.Group == "bulk" && (g.Failed != 1 || g.Queued != 0 || g.Running != 0) {
			t.Fatal(g)
		}
	}
}

func TestJobsProtectedSettingsAndScheduleOwnership(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	r, err := db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	r = r.WithCatalog(repo.snapshot)
	sys, err := r.SaveSchedule(ctx, jobs.Schedule{Group: "storage", Kind: "maintenance", Cron: "0 * * * *", Enabled: true, Payload: json.RawMessage(`{"system":true}`)})
	if err != nil {
		t.Fatal(err)
	}
	err = r.WithSettingsAccess(ctx, admin, "read", func(a jobs.Administration) error {
		ss, err := a.Schedules(ctx)
		if err != nil || len(ss) != 1 || len(ss[0].Payload) != 0 {
			t.Fatal("listed private payload", err)
		}
		_, err = a.AddQueue(ctx, "bulk")
		return err
	})
	if !errors.Is(err, access.ErrForbidden) {
		t.Fatal("read capability allowed queue creation", err)
	}
	var owned jobs.Schedule
	err = r.WithSettingsAccess(ctx, admin, "update", func(a jobs.Administration) error {
		var err error
		owned, err = a.SaveSchedule(ctx, jobs.Schedule{Kind: bulk.ExportKind, Group: bulk.Group, Cron: "0 * * * *", Enabled: true, Payload: json.RawMessage(`{"object":"Album"}`)})
		return err
	})
	if err != nil || owned.SubjectID != admin.SubjectID {
		t.Fatal(owned, err)
	}
	err = r.WithSettingsAccess(ctx, admin, "read", func(a jobs.Administration) error {
		_, err := a.LockOwnedExportSchedule(ctx, owned.ID)
		return err
	})
	if !errors.Is(err, access.ErrForbidden) {
		t.Fatal("read grant exposed the stored selection", err)
	}
	err = r.WithSettingsAccess(ctx, admin, "update", func(a jobs.Administration) error {
		s, err := a.LockOwnedExportSchedule(ctx, owned.ID)
		if err != nil || string(s.Payload) != string(owned.Payload) {
			t.Fatal("load own export for timing change", s, err)
		}
		s.Enabled = false
		changed, err := a.SaveSchedule(ctx, s)
		if err != nil || changed.Enabled || changed.NextRun != nil || string(changed.Payload) != string(owned.Payload) {
			t.Fatal("schedule changed selection", changed, err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, update := range []bool{false, true} {
		err = r.WithSettingsAccess(ctx, admin, "update", func(a jobs.Administration) error {
			if update {
				_, err := a.SaveSchedule(ctx, jobs.Schedule{ID: sys.ID, Kind: "export", Group: "bulk", Cron: "0 1 * * *", Enabled: true})
				return err
			}
			return a.DeleteSchedule(ctx, sys.ID)
		})
		if !errors.Is(err, jobs.ErrNotFound) {
			t.Fatal("managed system schedule", update, err)
		}
	}
	err = r.WithSettingsAccess(ctx, admin, "update", func(a jobs.Administration) error { return a.DeleteSchedule(ctx, owned.ID) })
	if err != nil {
		t.Fatal(err)
	}
	formerUser, err := r.SaveSchedule(ctx, jobs.Schedule{SubjectID: identity.New(), Group: bulk.Group, Kind: bulk.ExportKind, Cron: "0 * * * *", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	err = r.WithSettingsAccess(ctx, admin, "update", func(a jobs.Administration) error {
		if _, e := a.LockOwnedExportSchedule(ctx, formerUser.ID); !errors.Is(e, jobs.ErrNotFound) {
			t.Fatal("foreign export selection", e)
		}
		_, err := a.SaveSchedule(ctx, jobs.Schedule{ID: formerUser.ID, Kind: "export", Group: "bulk", Cron: "0 1 * * *", Enabled: true})
		return err
	})
	if !errors.Is(err, jobs.ErrNotFound) {
		t.Fatal("administrator rewrote another subject's workload", err)
	}
	err = r.WithSettingsAccess(ctx, admin, "update", func(a jobs.Administration) error { return a.DeleteSchedule(ctx, formerUser.ID) })
	if err != nil {
		t.Fatal("administrator could not stop former user's schedule", err)
	}
	bogus := admin
	bogus.SubjectID = identity.New()
	if err = r.WithSettingsAccess(ctx, bogus, "update", func(a jobs.Administration) error { t.Fatal("unknown user reached admin methods"); return nil }); err == nil {
		t.Fatal("unknown identity accepted")
	}
}

func TestJobsFairnessAndOldestBacklogAge(t *testing.T) {
	ctx := t.Context()
	r, pool := jobFixture(t)
	only := []string{"test"}
	for range 3 {
		if _, err := r.Enqueue(ctx, jobs.Request{Group: "workflows", Kind: "test"}); err != nil {
			t.Fatal(err)
		}
	}
	first, err := r.Claim(ctx, only, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = r.Enqueue(ctx, jobs.Request{Group: "bulk", Kind: "test"}); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET created_at=clock_timestamp()-interval '2 minutes' WHERE group_id='bulk'`); err != nil {
		t.Fatal(err)
	}
	ss, err := r.Statistics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range ss {
		if g.Group == "bulk" && (g.Queued != 1 || g.OldestQueuedAt == nil || g.OldestAgeSeconds < 120) {
			t.Fatal(g)
		}
	}
	next, err := r.Claim(ctx, only, time.Minute)
	if err != nil || next.Group != "bulk" {
		t.Fatal("hot workflow group starved bulk", next, err)
	}
	if err = r.SetGroup(ctx, jobs.GroupSettings{ID: "workflows", Enabled: false}); err != nil {
		t.Fatal(err)
	}
	if _, err = r.Claim(ctx, only, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("disabled group dispatched", err)
	}
	if err = r.Finish(ctx, first, jobs.Step{Done: true}); err != nil {
		t.Fatal(err)
	}
	g := jobs.GroupSettings{ID: "workflows", Enabled: true, Cron: "*/5 * * * *", Timezone: "Europe/Moscow"}
	if err = r.SetGroup(ctx, g); err != nil {
		t.Fatal(err)
	}
	if _, err = r.Claim(ctx, only, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("reconfigured group ignored cron", err)
	}
	g.Cron = ""
	if err = r.SetGroup(ctx, g); err != nil {
		t.Fatal(err)
	}
	if _, err = r.Claim(ctx, only, time.Minute); err != nil {
		t.Fatal(err)
	}
}

func TestJobsConcurrentSubmissionsAndWorkers(t *testing.T) {
	ctx := t.Context()
	r, _ := jobFixture(t)
	req := jobs.Request{Group: "workflows", Kind: "workflow", DedupKey: "event"}
	type result struct {
		job jobs.Job
		err error
	}
	// The same event can arrive concurrently at several daemon processes.
	const count = 8
	submissions := make(chan result, count)
	for range count {
		go func() {
			j, err := r.Enqueue(ctx, req)
			submissions <- result{j, err}
		}()
	}
	var id string
	for range count {
		res := <-submissions
		if res.err != nil || id != "" && res.job.ID != id {
			t.Fatal("duplicate active submission", res)
		}
		id = res.job.ID
	}
	req.DedupKey = ""
	for range count - 1 {
		if _, err := r.Enqueue(ctx, req); err != nil {
			t.Fatal(err)
		}
	}
	// While the first two leases are held no other worker may receive either
	// job or lane. SKIP LOCKED is allowed to yield a transient empty poll.
	active := map[string]string{}
	for poll := 0; poll < count && len(active) < 2; poll++ {
		attempts := make(chan result, count)
		for range count {
			go func() {
				j, err := r.Claim(ctx, []string{req.Kind}, time.Minute)
				attempts <- result{j, err}
			}()
		}
		for range count {
			res := <-attempts
			if errors.Is(res.err, jobs.ErrEmpty) {
				continue
			}
			if res.err != nil || active[res.job.QueueID] != "" {
				t.Fatal("overlapping lease on lane", res)
			}
			for _, leased := range active {
				if leased == res.job.ID {
					t.Fatal("duplicate job execution", leased)
				}
			}
			active[res.job.QueueID] = res.job.ID
		}
	}
	if len(active) != 2 {
		t.Fatalf("got %d occupied lanes, want two", len(active))
	}
	if _, err := r.Claim(ctx, []string{req.Kind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("dispatched beyond capacity", err)
	}
}

func TestImportPositionSurvivesDiscardingTheSource(t *testing.T) {
	r, _ := jobFixture(t)
	ctx := t.Context()
	for _, source := range []string{"ndjson", "sheet"} {
		digest := strings.Repeat("0", 64)
		payload := json.RawMessage(`{"input":"` + source + `","object":"Order","batchSize":1,"rows":4,"pages":4,"revision":"` + digest + `","sha256":"` + digest + `"}`)
		task, err := r.Enqueue(ctx, jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: "owner", Payload: payload})
		if err != nil {
			t.Fatal(err)
		}
		job, err := r.Claim(ctx, []string{bulk.ImportKind}, time.Minute)
		if err != nil || task.ID != job.ID {
			t.Fatal(job, err)
		}
		// Even the bounded fallback for oversized reports must retain the position.
		row := &jobs.RowFailure{Row: 4, Issues: []records.FieldError{{Field: strings.Repeat("x", maxRowFailureJSON), Code: "required"}}}
		if err := r.Fail(ctx, job, 0, true, jobs.Failure{Code: jobs.FailurePermanent, Row: row}); err != nil {
			t.Fatal(err)
		}
		got, err := r.GetOwnedJob(ctx, task.ID, "owner")
		var want int64
		if source == "sheet" {
			want = 5
		}
		if err != nil || got.RowFailure == nil || got.RowFailure.Row != 4 || got.RowFailure.SourceRow != want || got.RowFailure.Additional != 1 {
			t.Fatalf("%s: %+v, %v", source, got.RowFailure, err)
		}
	}
}

func TestJobsRetainImportInputOnlyUntilTerminalTransition(t *testing.T) {
	for _, succeed := range []bool{false, true} {
		ctx := t.Context()
		r, pool := jobFixture(t)
		in, err := r.Enqueue(ctx, jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, Payload: json.RawMessage(`{"input":"private"}`)})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = pool.Exec(ctx, `INSERT INTO mpcrm_jobs.import_pages(job_id,ordinal,data) VALUES($1,0,'[123456789012345678901234567890]')`, in.ID); err != nil {
			t.Fatal(err)
		}
		check := func(want bool) {
			t.Helper()
			var payload, pages bool
			if err := pool.QueryRow(ctx, `SELECT payload::text<>'{}',EXISTS(SELECT FROM mpcrm_jobs.import_pages WHERE job_id=$1) FROM mpcrm_jobs.jobs WHERE id=$1`, in.ID).Scan(&payload, &pages); err != nil || payload != want || pages != want {
				t.Fatalf("private input after transition: payload=%v pages=%v want=%v err=%v", payload, pages, want, err)
			}
		}
		claim := func() jobs.Job {
			t.Helper()
			j, err := r.Claim(ctx, []string{bulk.ImportKind}, time.Minute)
			if err != nil {
				t.Fatal(err)
			}
			return j
		}
		j := claim()
		if err = r.Fail(ctx, j, 0, false, jobs.Failure{Code: jobs.FailureHandler}); err != nil {
			t.Fatal(err)
		}
		check(true)
		j = claim()
		if err = r.Finish(ctx, j, jobs.Step{Processed: 1}); err != nil {
			t.Fatal(err)
		}
		check(true)
		j = claim()
		if succeed {
			err = r.Finish(ctx, j, jobs.Step{Done: true, Processed: 1})
		} else {
			err = r.Fail(ctx, j, 0, true, jobs.Failure{Code: jobs.FailurePermanent})
		}
		if err != nil {
			t.Fatal(err)
		}
		check(false)
		summary, err := r.GetJob(ctx, in.ID)
		if err != nil || summary.CreatedAt.IsZero() || summary.LastFailureAt == nil || (!succeed && (summary.State != "failed" || summary.LastError != jobs.FailurePermanent || summary.Processed != 1)) || (succeed && (summary.State != "succeeded" || summary.Processed != 2)) {
			t.Fatal(summary, err)
		}
	}
}

func TestJobsNotBeforeAndCronAdmission(t *testing.T) {
	ctx := t.Context()
	r, pool := jobFixture(t)
	start := time.Now().UTC().Truncate(time.Microsecond).Add(2 * time.Hour)
	req := jobs.Request{Group: "mail", Kind: "wait_for_payment", DedupKey: "invoice", NotBefore: start}
	j, err := r.Enqueue(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	if again, err := r.Enqueue(ctx, req); err != nil || again.ID != j.ID {
		t.Fatal(again, err)
	}
	req.NotBefore = req.NotBefore.Add(time.Second)
	if _, err := r.Enqueue(ctx, req); !errors.Is(err, jobs.ErrConflict) {
		t.Fatal("different requested time shared active job", err)
	}
	req.NotBefore = time.Time{}
	if _, err := r.Enqueue(ctx, req); !errors.Is(err, jobs.ErrConflict) {
		t.Fatal("unscheduled submission matched explicitly timed job", err)
	}
	triggertick := func() {
		t.Helper()
		if _, err := pool.Exec(ctx, `UPDATE mpcrm_jobs.groups SET next_run=clock_timestamp()-interval '1 minute' WHERE id='mail'`); err != nil {
			t.Fatal(err)
		}
		if err := r.Tick(ctx); err != nil {
			t.Fatal(err)
		}
	}
	noClaim := func(reason string) {
		t.Helper()
		if _, err := r.Claim(ctx, []string{req.Kind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
			t.Fatal(reason, err)
		}
	}
	triggertick()
	noClaim("future job was claimed")
	var due, requested time.Time
	if err = pool.QueryRow(ctx, `SELECT due,requested_start FROM mpcrm_jobs.jobs WHERE id=$1`, j.ID).Scan(&due, &requested); err != nil || !start.Equal(due) || !start.Equal(requested) {
		t.Fatal(due, requested, err)
	}
	// The requested time has now passed, just after the preceding cron cutoff.
	afterCutoff := func() {
		t.Helper()
		if _, err := pool.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET due=(SELECT cutoff+interval '1 microsecond' FROM mpcrm_jobs.groups WHERE id='mail') WHERE id=$1`, j.ID); err != nil {
			t.Fatal(err)
		}
	}
	afterCutoff()
	noClaim("newly due work entered an already released cron batch")
	triggertick()
	work, err := r.Claim(ctx, []string{req.Kind}, time.Minute)
	if err != nil || work.ID != j.ID {
		t.Fatal(work, err)
	}
	if err = r.Finish(ctx, work, jobs.Step{Done: true, NotBefore: start}); !errors.Is(err, jobs.ErrInvalid) {
		t.Fatal("terminal step scheduled future work", err)
	}
	if err = r.Finish(ctx, work, jobs.Step{Processed: 3, Checkpoint: json.RawMessage(`{"paid":false}`), NotBefore: start}); err != nil {
		t.Fatal(err)
	}
	noClaim("checkpoint resumed before its deadline")
	if err = pool.QueryRow(ctx, `SELECT due FROM mpcrm_jobs.jobs WHERE id=$1`, j.ID).Scan(&due); err != nil || !start.Equal(due) {
		t.Fatal(due, err)
	}
	afterCutoff()
	resumed, err := r.Claim(ctx, []string{req.Kind}, time.Minute)
	if err != nil || resumed.ID != j.ID || resumed.Token == work.Token || resumed.Attempts != 1 || resumed.Processed != 3 || !json.Valid(resumed.Checkpoint) {
		t.Fatal(resumed, err)
	}
}

func TestJobsExpiredLeaseHasConsistentMonitoring(t *testing.T) {
	ctx := t.Context()
	r, pool := jobFixture(t)
	input, err := r.Enqueue(ctx, jobs.Request{Group: "bulk", Kind: "report"})
	if err != nil {
		t.Fatal(err)
	}
	claimed, err := r.Claim(ctx, []string{"report"}, time.Minute)
	if err != nil || claimed.ID != input.ID {
		t.Fatal(claimed, err)
	}
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`, input.ID); err != nil {
		t.Fatal(err)
	}
	one, err := r.GetJob(ctx, input.ID)
	if err != nil || one.State != "queued" || one.QueueID != "" {
		t.Fatal(one, err)
	}
	for state, count := range map[string]int{"queued": 1, "running": 0} {
		got, err := r.ListJobs(ctx, jobs.Filter{Group: "bulk", State: state})
		if err != nil || len(got) != count {
			t.Fatal(state, got, err)
		}
	}
	groups, err := r.Statistics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range groups {
		if g.Group == "bulk" && (g.Running != 0 || g.Queued != 1) {
			t.Fatal(g)
		}
	}
	lanes, err := r.Queues(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range lanes {
		if q.ID == claimed.QueueID && q.JobID != "" {
			t.Fatal(q)
		}
	}
}

func TestJobsRetainBoundedJSONAndDeduplicateEquivalentObjects(t *testing.T) {
	ctx := t.Context()
	r, _ := jobFixture(t)
	const wire = `{"n":1e12, "flags":[false,{"b":2,"a":1}]}`
	req := jobs.Request{Group: "bulk", Kind: "echo", DedupKey: "example", SubjectID: "user", Payload: json.RawMessage(wire)}
	newJob, err := r.Enqueue(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	req.Payload = json.RawMessage(`{  "flags" : [false, {"a":1,"b":2}], "n":1e12 }`)
	same, err := r.Enqueue(ctx, req)
	if err != nil || same.ID != newJob.ID {
		t.Fatal(same, err)
	}
	j, err := r.Claim(ctx, []string{req.Kind}, time.Minute)
	if err != nil || string(j.Payload) != wire {
		t.Fatal("job changed JSON representation", string(j.Payload), err)
	}
	s, err := r.SaveSchedule(ctx, jobs.Schedule{Group: "bulk", Kind: "echo", Cron: "0 * * * *", Enabled: true, Payload: json.RawMessage(wire)})
	if err != nil || string(s.Payload) != wire {
		t.Fatal("schedule changed JSON representation", s, err)
	}
	if err = r.Finish(ctx, j, jobs.Step{Checkpoint: json.RawMessage(wire), Result: json.RawMessage(wire)}); err != nil {
		t.Fatal(err)
	}
	j, err = r.Claim(ctx, []string{req.Kind}, time.Minute)
	if err != nil || string(j.Checkpoint) != wire {
		t.Fatal("checkpoint changed JSON representation", j, err)
	}
	if err = r.Finish(ctx, j, jobs.Step{Done: true}); err != nil {
		t.Fatal(err)
	}
	pages, err := r.JobResult(ctx, j.ID, "user", 0, 1)
	if err != nil || len(pages) != 1 || string(pages[0].Data) != wire {
		t.Fatal("published page changed JSON representation", pages, err)
	}
	req.Payload = json.RawMessage(`{"n":1,"n":2}`)
	if _, err = r.Enqueue(ctx, req); !errors.Is(err, jobs.ErrInvalid) {
		t.Fatal("duplicate key accepted", err)
	}
}

func TestJobsTransactionalFinishRollsBackProgressAndImportCleanup(t *testing.T) {
	ctx := t.Context()
	r, pool := jobFixture(t)
	req := jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, Payload: json.RawMessage(`{"input":"ndjson"}`), DedupKey: "submission"}
	input, err := r.Enqueue(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `INSERT INTO mpcrm_jobs.import_pages(job_id,ordinal,data) VALUES($1,0,'[]')`, input.ID); err != nil {
		t.Fatal(err)
	}
	j, err := r.Claim(ctx, []string{bulk.ImportKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	rollback := errors.New("record transaction aborted")
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if err := FinishJobTx(ctx, tx, j, jobs.Step{Done: true, Processed: 1}); err != nil {
			return err
		}
		return rollback
	})
	if !errors.Is(err, rollback) {
		t.Fatal(err)
	}
	got, err := r.GetJob(ctx, input.ID)
	if err != nil || got.State != "running" || got.Processed != 0 {
		t.Fatal(got, err)
	}
	var present bool
	if err = pool.QueryRow(ctx, `SELECT payload_digest IS NOT NULL AND payload::text<>'{}' AND EXISTS(SELECT FROM mpcrm_jobs.import_pages WHERE job_id=$1) FROM mpcrm_jobs.jobs WHERE id=$1`, j.ID).Scan(&present); err != nil || !present {
		t.Fatal(present, err)
	}
	if err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error { return FinishJobTx(ctx, tx, j, jobs.Step{Done: true, Processed: 1}) }); err != nil {
		t.Fatal(err)
	}
	if err = r.Finish(ctx, j, jobs.Step{Done: true, Processed: 1}); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal("double finish", err)
	}
	if err = pool.QueryRow(ctx, `SELECT payload_digest IS NULL AND payload::text='{}' AND NOT EXISTS(SELECT FROM mpcrm_jobs.import_pages WHERE job_id=$1) FROM mpcrm_jobs.jobs WHERE id=$1`, j.ID).Scan(&present); err != nil || !present {
		t.Fatal("terminal commit left private input", present, err)
	}
}

func TestOwnerCancelFencesClaimAndKeepsCommittedPages(t *testing.T) {
	r, pool := jobFixture(t)
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `ALTER TABLE mpcrm_jobs.jobs DROP CONSTRAINT job_lifecycle, ADD CONSTRAINT jobs_state_check CHECK(state IN ('queued','running','succeeded','failed'))`); err != nil {
		t.Fatal(err)
	}
	r, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	req := jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: "owner", DedupKey: "manual", Payload: json.RawMessage(`{"object":"Note"}`)}
	queued, err := r.Enqueue(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	claim := func() jobs.Job {
		j, err := r.Claim(ctx, []string{bulk.ImportKind}, time.Minute)
		if err != nil || j.ID != queued.ID {
			t.Fatal(j, err)
		}
		return j
	}
	if err := r.Finish(ctx, claim(), jobs.Step{Processed: 3, Checkpoint: json.RawMessage(`{"page":1}`)}); err != nil {
		t.Fatal(err)
	}
	active := claim()
	list := *r
	list.adminSubject = "owner"
	if rows, err := list.ListJobs(ctx, jobs.Filter{Group: bulk.Group}); err != nil || len(rows) != 1 || !rows[0].CanCancel {
		t.Fatal("running owned import", rows, err)
	}
	if _, err = r.CancelOwnedJob(ctx, active.ID, "other"); !errors.Is(err, jobs.ErrNotFound) {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		j, err := r.CancelOwnedJob(ctx, active.ID, "owner")
		if err != nil || j.State != "canceled" || j.Processed != 3 {
			t.Fatal(j, err)
		}
	}
	if err = r.Finish(ctx, active, jobs.Step{Done: true}); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal(err)
	}
	if rows, err := list.ListJobs(ctx, jobs.Filter{Group: bulk.Group}); err != nil || len(rows) != 1 || rows[0].CanCancel {
		t.Fatal("canceled import advertised cancellation", rows, err)
	}
	if j, err := r.Enqueue(ctx, req); err != nil || j.ID != queued.ID || j.State != "canceled" {
		t.Fatal(j, err)
	}
	stats, err := r.Statistics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var count int64
	for _, s := range stats {
		count += s.Canceled
	}
	if count != 1 {
		t.Fatal(stats)
	}
	req.DedupKey = "other"
	queued, err = r.Enqueue(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	if err = r.Finish(ctx, claim(), jobs.Step{Done: true}); err != nil {
		t.Fatal(err)
	}
	if _, err = r.CancelOwnedJob(ctx, queued.ID, "owner"); !errors.Is(err, jobs.ErrConflict) {
		t.Fatal(err)
	}
}
