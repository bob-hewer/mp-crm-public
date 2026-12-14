package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestBulkImportReplayAndExportCurrentGrants(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"detail":{"type":"short_text"}}}`)}})
	db := &Service{sessionPool: pool}
	accounts := db.Accounts()
	invite, err := accounts.IssueInvitation(ctx, admin, "bulkreader", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err = iam.NewRegistration(accounts).Register(ctx, "bulkreader", "ordinary fixture password", &invite); err != nil {
		t.Fatal(err)
	}
	subject, _, err := accounts.Credential(ctx, "bulkreader")
	if err != nil {
		t.Fatal(err)
	}
	actor := access.Principal{SubjectID: subject}
	role, err := repo.Create(ctx, admin, "Role", records.Change{Values: map[string]any{"name": "Bulk reader", "key": "bulk_reader", "users": []any{map[string]any{"id": subject}}}})
	if err != nil {
		t.Fatal(err)
	}
	policy := records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "create", Scope: "own", Fields: []string{"name"}},
		{RoleID: role.ID, Action: "read", Scope: "own", Fields: []string{"name"}},
	}}
	if err = repo.publishACL(ctx, admin, "Note", policy); err != nil {
		t.Fatal(err)
	}
	if _, err = repo.Create(ctx, admin, "Note", records.Change{Values: map[string]any{"name": "another owner's row"}}); err != nil {
		t.Fatal(err)
	}
	dbJobs, err := db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	svc := bulk.New(repo.RecordRepository)
	if _, _, err := repo.PrepareSheetImport(ctx, actor, "Note", repo.catalog.Digest(), repo.catalog, false); err != nil {
		t.Fatal(err)
	}
	if _, _, err := repo.PrepareSheetImport(ctx, actor, "Note", repo.catalog.Digest(), repo.catalog, true); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("non-admin skipped automations", err)
	}
	if _, _, err := repo.PrepareSheetImport(ctx, admin, "Note", repo.catalog.Digest(), repo.catalog, true); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SubmitSheetExport(ctx, actor, json.RawMessage(`{"object":"Note","format":"csv","columns":[{"field":"detail","header":"Hidden"}]}`), ""); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("selected hidden column", err)
	}
	enqueue := func(kind, input string) jobs.Job {
		t.Helper()
		if _, err := dbJobs.Enqueue(ctx, jobs.Request{Group: bulk.Group, Kind: kind, SubjectID: subject, Payload: json.RawMessage(input)}); err != nil {
			t.Fatal(err)
		}
		j, err := dbJobs.Claim(ctx, []string{kind}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		return j
	}
	// A denied field in the second row must roll back the first row as well.
	j := enqueue(bulk.ImportKind, `{"object":"Note","rows":[{"values":{"name":"rolled back"}},{"values":{"name":"denied","detail":"forbidden"}}]}`)
	if _, err := svc.Import(ctx, j); !errors.Is(err, jobs.ErrPermanent) || !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if err := dbJobs.Fail(ctx, j, 0, true, jobs.Failure{Code: "permanent_failure"}); err != nil {
		t.Fatal(err)
	}
	if rows, err := repo.List(ctx, actor, "Note", records.ListOptions{Limit: 100}); err != nil || len(rows) != 0 {
		t.Fatal(rows, err)
	}
	j = enqueue(bulk.ImportKind, `{"object":"Note","rows":[{"values":{"name":"first"}},{"values":{"name":"second"}}]}`)
	step, err := svc.Import(ctx, j)
	if err != nil || step.Processed != 2 || !step.Done {
		t.Fatal(step, err)
	}
	// The old worker never acknowledges its returned step. Both effects and
	// terminal progress must already be visible to a second connection.
	complete := j
	summary, err := dbJobs.GetJob(ctx, j.ID)
	if err != nil || !step.Committed || summary.State != "succeeded" || summary.Processed != 2 {
		t.Fatal(summary, step, err)
	}
	if _, err = svc.Import(ctx, j); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal("old token still active", err)
	}
	rows, err := repo.List(ctx, actor, "Note", records.ListOptions{Limit: 100})
	if err != nil || len(rows) != 2 {
		t.Fatal(rows, err)
	}
	ids, err := repo.BulkIDsAfter(ctx, actor, "Note", "", 1)
	if err != nil || len(ids) != 1 || ids[0] != rows[0].ID {
		t.Fatal(ids, err)
	}
	ids, err = repo.BulkIDsAfter(ctx, actor, "Note", ids[0], 1)
	if err != nil || len(ids) != 1 || ids[0] != rows[1].ID {
		t.Fatal(ids, err)
	}
	if _, err = repo.Update(ctx, admin, "Note", rows[0].ID, records.Change{Version: 1, Values: map[string]any{"detail": "sensitive"}}); err != nil {
		t.Fatal(err)
	}
	j = enqueue(bulk.ExportKind, `{"object":"Note"}`)
	step, err = svc.Export(ctx, j)
	if err != nil || step.Processed != 2 || !step.Done {
		t.Fatal(step, err)
	}
	if err = dbJobs.Finish(ctx, j, step); err != nil {
		t.Fatal(err)
	}
	if _, err = dbJobs.JobResult(ctx, j.ID, admin.SubjectID, 0, 1); !errors.Is(err, jobs.ErrNotFound) {
		t.Fatal("cross owner result", err)
	}
	pages, err := dbJobs.JobResult(ctx, j.ID, subject, 0, 1)
	if err != nil || len(pages) != 1 {
		t.Fatal(pages, err)
	}
	got, err := svc.Result(ctx, actor, pages[0].Data)
	if err != nil || len(got) != 2 || len(got[0].Values) != 1 || got[0].Values["name"] == nil {
		t.Fatal(got, err)
	}
	// Lose a nonterminal acknowledgement too. A subsequent access revocation
	// may fail the new page, but cannot hide rows committed by the earlier one.
	partial := enqueue(bulk.ImportKind, `{"object":"Note","batchSize":1,"rows":[{"values":{"name":"committed"}},{"values":{"name":"must not be created"}}]}`)
	page, err := svc.Import(ctx, partial)
	if err != nil || !page.Committed || page.Done || page.Processed != 1 {
		t.Fatal(page, err)
	}
	summary, err = dbJobs.GetJob(ctx, partial.ID)
	if err != nil || summary.State != "queued" || summary.Processed != 1 {
		t.Fatal(summary, err)
	}
	if _, err = repo.Update(ctx, admin, "Role", role.ID, records.Change{Version: role.Version, Values: map[string]any{"users": []any{}}}); err != nil {
		t.Fatal(err)
	}
	if got, err = svc.Result(ctx, actor, pages[0].Data); len(got) != 0 || !errors.Is(err, records.ErrForbidden) {
		t.Fatal("revealed revoked data", got, err)
	}
	for _, old := range []jobs.Job{partial, complete} {
		if err := dbJobs.Fail(ctx, old, 0, true, jobs.Failure{Code: jobs.FailurePermanent}); !errors.Is(err, jobs.ErrLeaseLost) {
			t.Fatal("stale worker could change progress", err)
		}
	}
	summary, err = dbJobs.GetJob(ctx, complete.ID)
	if err != nil || summary.State != "succeeded" || summary.Processed != 2 {
		t.Fatal(summary, err)
	}
	next, err := dbJobs.Claim(ctx, []string{bulk.ImportKind}, time.Minute)
	if err != nil || next.ID != partial.ID || next.Processed != 1 || next.Token == partial.Token {
		t.Fatal(next, err)
	}
	if step, err := svc.Import(ctx, next); !errors.Is(err, jobs.ErrPermanent) || step.Committed {
		t.Fatal("revoked import continued", step, err)
	}
	if err = dbJobs.Fail(ctx, next, 0, true, jobs.Failure{Code: jobs.FailurePermanent}); err != nil {
		t.Fatal(err)
	}
	summary, err = dbJobs.GetJob(ctx, partial.ID)
	if err != nil || summary.State != "failed" || summary.Processed != 1 {
		t.Fatal(summary, err)
	}
	all, err := repo.List(ctx, admin, "Note", records.ListOptions{Limit: 100})
	if err != nil || len(all) != 4 {
		t.Fatal("mismatched durable effects", len(all), err)
	}

}

// Once the transition is locked, its transaction owns the lane until commit.
// A slow graph rule may outlive the original lease without a competing claim
// committing the same input or observing a premature checkpoint.
func TestBulkCommitKeepsLaneDuringRecordTransaction(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	queue, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_, err = queue.Enqueue(ctx, jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: p.SubjectID, Payload: json.RawMessage(`{"object":"Note","rows":[{"values":{"name":"slow page"}}]}`)})
	if err != nil {
		t.Fatal(err)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	unlock := sync.OnceFunc(func() { close(release) })
	defer unlock()
	repo = repo.WithGraphRules(records.GraphRules{BeforeSave: func(ctx context.Context, _ access.Principal, _ *records.Graph) error {
		close(entered)
		select {
		case <-release:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}})
	j, err := queue.Claim(ctx, []string{bulk.ImportKind}, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	type result struct {
		step jobs.Step
		err  error
	}
	done := make(chan result, 1)
	go func() { s, err := bulk.New(repo).Import(ctx, j); done <- result{s, err} }()
	select {
	case <-entered:
	case got := <-done:
		t.Fatal("did not reach record transaction", got)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	// Wait for the specific persisted lease using the database's own clock.
	if _, err = pool.Exec(ctx, `SELECT pg_sleep(greatest(0,extract(epoch FROM lease_until-clock_timestamp()))::float8+0.02) FROM mpcrm_jobs.jobs WHERE id=$1`, j.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = queue.Claim(ctx, []string{bulk.ImportKind}, time.Second); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("claimed the lane of a still-running transaction", err)
	}
	// The monitoring view labels expired leases as queued. Inspect the durable
	// state here to verify that no checkpoint has become visible before commit.
	var state string
	var processed int64
	if err := pool.QueryRow(ctx, `SELECT state,processed FROM mpcrm_jobs.jobs WHERE id=$1`, j.ID).Scan(&state, &processed); err != nil || state != "running" || processed != 0 {
		t.Fatal(state, processed, err)
	}
	unlock()
	select {
	case got := <-done:
		if got.err != nil || !got.step.Committed {
			t.Fatal(got)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	after, err := queue.GetJob(ctx, j.ID)
	if err != nil || after.State != "succeeded" || after.Processed != 1 {
		t.Fatal(after, err)
	}
	rows, err := repo.List(ctx, p, "Note", records.ListOptions{Limit: 100})
	if err != nil || len(rows) != 1 {
		t.Fatal(len(rows), err)
	}
}

// A single-slot runner requests its next claim only after the previous
// acknowledgement. Stop there so the test can inspect the committed state.
type singleStepQueue struct {
	*JobRepository
	stop    context.CancelFunc
	claimed bool
}

func (q *singleStepQueue) Claim(ctx context.Context, kinds []string, lease time.Duration) (jobs.Job, error) {
	if q.claimed {
		q.stop()
		return jobs.Job{}, jobs.ErrEmpty
	}
	q.claimed = true
	return q.JobRepository.Claim(ctx, kinds, lease)
}

func runImportStep(t *testing.T, queue *JobRepository, svc *bulk.Service) {
	t.Helper()
	runCtx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	handlers := jobs.NewRegistry()
	svc.RegisterImport(handlers)
	jobs.NewRunner(&singleStepQueue{JobRepository: queue, stop: stop}, handlers, 1).Run(runCtx)
	if runCtx.Err() != context.Canceled {
		t.Fatal("worker did not release its lane")
	}
}

func TestImportInputPageRetainsAttemptLimit(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, nil)
	queue, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	job, err := queue.Enqueue(ctx, jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: p.SubjectID, Payload: json.RawMessage(`{"object":"Role","rows":[{"values":{"name":"Ordinary input","key":"ordinary_input"}}]}`)})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = queue.Claim(ctx, []string{bulk.ImportKind}, time.Minute); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET attempts=8,lease_until=clock_timestamp() WHERE id=$1`, job.ID); err != nil {
		t.Fatal(err)
	}
	runImportStep(t, queue, bulk.New(repo))
	result, err := queue.GetJob(ctx, job.ID)
	if err != nil || result.State != "failed" || result.LastError != jobs.FailureExhausted || result.Processed != 0 {
		t.Fatal("ordinary input ran after lease exhaustion", result, err)
	}
}

func TestRoleImportOnlyCompletesAfterPublication(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	publish := repo.publishRoles
	outage := errors.New("publication unavailable")
	calls := 0
	repo = repo.WithRolePublication(func(ctx context.Context) error {
		calls++
		if calls <= 8 {
			return outage
		}
		return publish(ctx)
	})
	queue, err := db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	svc := bulk.New(repo)
	created, err := queue.Enqueue(ctx, jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: p.SubjectID, Payload: json.RawMessage(`{"object":"Role","rows":[{"values":{"name":"Imported audience","key":"imported_audience"}}]}`)})
	if err != nil {
		t.Fatal(err)
	}
	claim := func() jobs.Job {
		t.Helper()
		j, err := queue.Claim(ctx, []string{bulk.ImportKind}, time.Minute)
		if err != nil || j.ID != created.ID {
			t.Fatal(j, err)
		}
		return j
	}
	check := func(state string, pending int) {
		t.Helper()
		j, err := queue.GetJob(ctx, created.ID)
		if err != nil || j.State != state || j.Processed != 1 {
			t.Fatal(j, err)
		}
		roles, err := db.PendingRoleKeys(ctx)
		if err != nil || len(roles) != pending || (pending != 0 && roles["imported_audience"] == "") {
			t.Fatal(roles, err)
		}
	}
	j := claim()
	step, err := svc.Import(ctx, j)
	if err != nil || !step.Committed || step.Done || calls != 0 {
		t.Fatal("role page must commit a continuation", step, calls, err)
	}
	check("queued", 1)
	j = claim()
	if _, err = svc.Import(ctx, j); !errors.Is(err, records.ErrUnavailable) {
		t.Fatal("publication failure must be retryable", err)
	}
	if err = queue.Fail(ctx, j, 0, false, jobs.Failure{Code: jobs.FailureHandler}); err != nil {
		t.Fatal(err)
	}
	check("queued", 1)

	for attempt := 2; attempt <= 8; attempt++ {
		runImportStep(t, queue, svc)
		check("queued", 1)
		if calls != attempt {
			t.Fatalf("publication calls=%d, want %d", calls, attempt)
		}
		// Make the next attempt eligible without waiting for real backoff.
		if _, err = pool.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET due=clock_timestamp() WHERE id=$1`, created.ID); err != nil {
			t.Fatal(err)
		}
	}
	// Publication succeeds but its worker crashes before acknowledging the step.
	j = claim()
	if j.Attempts != 9 || j.Processed != 1 || string(j.Payload) == "{}" {
		t.Fatal("lost import progress or input", j)
	}
	step, err = svc.Import(ctx, j)
	if err != nil || step.Committed || !step.Done || step.Processed != 0 || calls != 9 {
		t.Fatal("publication must advance only the checkpoint", step, calls, err)
	}
	check("running", 0)
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET lease_until=clock_timestamp() WHERE id=$1`, j.ID); err != nil {
		t.Fatal(err)
	}
	runImportStep(t, queue, svc)
	if calls != 10 {
		t.Fatalf("expected publication after worker restart, calls=%d", calls)
	}
	check("succeeded", 0)
}

func TestRoleImportCancelAfterCommit(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	queue, err := db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	created, err := queue.Enqueue(ctx, jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: p.SubjectID, Payload: json.RawMessage(`{"object":"Role","batchSize":1,"rows":[{"values":{"name":"First","key":"imported_first"}},{"values":{"name":"Second","key":"imported_second"}}]}`)})
	if err != nil {
		t.Fatal(err)
	}
	runImportStep(t, queue, bulk.New(repo))
	pending, err := db.PendingRoleKeys(ctx)
	if err != nil || len(pending) != 1 || pending["imported_first"] == "" {
		t.Fatal(pending, err)
	}
	for range 2 {
		j, err := queue.CancelOwnedJob(ctx, created.ID, p.SubjectID)
		if err != nil || j.State != "canceled" || j.Processed != 1 {
			t.Fatal(j, err)
		}
	}
	reopened, err := db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	runImportStep(t, reopened, bulk.New(repo))
	pending, err = db.PendingRoleKeys(ctx)
	if err != nil || len(pending) != 0 {
		t.Fatalf("unpublished after cancellation: %+v %v", pending, err)
	}
	j, err := queue.GetJob(ctx, created.ID)
	if err != nil || j.State != "canceled" || j.Processed != 1 {
		t.Fatal(j, err)
	}
	page, err := repo.Query(ctx, p, "Role", records.Query{FilterText: `key = "imported_second"`})
	if err != nil || len(page.Items) != 0 {
		t.Fatal("import continued after cancellation", page, err)
	}
}
