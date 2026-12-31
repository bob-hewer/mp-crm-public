package postgres

import (
	"errors"
	"testing"
	"time"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
)

func TestUpgradeKeepsOwnerHistoryWithoutInventingScheduleOrigins(t *testing.T) {
	ctx := t.Context()
	r, pool := jobFixture(t)
	owner := "old-owner"
	manual, err := r.Enqueue(ctx, jobs.Request{Group: bulk.Group, Kind: bulk.ExportKind, SubjectID: owner})
	if err != nil {
		t.Fatal(err)
	}
	for _, req := range []jobs.Request{{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: "other"}, {Group: bulk.Group, Kind: "private-operation", SubjectID: owner}, {Group: "workflows", Kind: bulk.ExportKind, SubjectID: owner}} {
		if _, err = r.Enqueue(ctx, req); err != nil {
			t.Fatal(err)
		}
	}
	// Recreate the previous shape in this disposable database. Old runs
	// did not record their originating schedule or row diagnostics.
	if _, err = pool.Exec(ctx, `DROP INDEX mpcrm_jobs.jobs_owner_history; ALTER TABLE mpcrm_jobs.jobs DROP COLUMN schedule_id,DROP COLUMN row_failure`); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		r, err = (&Service{sessionPool: pool}).OpenJobs(ctx)
		if err != nil {
			t.Fatal(err)
		}
		history, err := r.ListOwnedBulkJobs(ctx, owner, "", 10, 0)
		if err != nil || len(history) != 1 || history[0].ID != manual.ID || history[0].ScheduleID != "" || history[0].RowFailure != nil {
			t.Fatalf("history %v: %v", history, err)
		}
		history, err = r.ListOwnedBulkJobs(ctx, owner, manual.ID, 10, 0)
		if err != nil || len(history) != 0 {
			t.Fatalf("incorrect provenance %v: %v", history, err)
		}
	}
}

func TestUpgradePreservesOnlyActiveClientKeys(t *testing.T) {
	ctx := t.Context()
	queue, pool := jobFixture(t)
	// Old versions released keys and erased import digests after completion.
	// The same old key can appear twice in history and on a pending run.
	const before = `ALTER TABLE mpcrm_jobs.jobs DROP COLUMN retain_key;
 CREATE UNIQUE INDEX jobs_active_dedup ON mpcrm_jobs.jobs(group_id,kind,subject_id,dedup_key)
 WHERE dedup_key<>'' AND state IN ('queued','running');
 INSERT INTO mpcrm_jobs.jobs(group_id,kind,subject_id,dedup_key,state,payload)
 VALUES ('bulk','record_import','owner','client-key','failed','{}'),
 ('bulk','record_import','owner','client-key','succeeded','{}')`
	req := jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: "owner", DedupKey: "client-key", Payload: []byte(`{"object":"Lead","rows":[{"values":{"amount":1}}]}`)}
	active, err := queue.Enqueue(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, before); err != nil {
		t.Fatal(err)
	}
	service := &Service{sessionPool: pool}
	queue, err = service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	j, err := queue.Claim(ctx, []string{bulk.ImportKind}, time.Minute)
	if err != nil || j.ID != active.ID {
		t.Fatal(j, err)
	}
	if err := queue.Finish(ctx, j, jobs.Step{Done: true, Processed: 1}); err != nil {
		t.Fatal(err)
	}
	queue, err = service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	req.Payload = []byte(`{ "rows":[{"values":{"amount":1}}],"object":"Lead"}`)
	again, err := queue.Enqueue(ctx, req)
	if err != nil || again.ID != active.ID || again.Processed != 1 || again.State != "succeeded" {
		t.Fatal("lost key over migration or restart", again, err)
	}
	req.Payload = []byte(`{ "rows":[{"values":{"amount":1.0}}],"object":"Lead"}`)
	if _, err := queue.Enqueue(ctx, req); !errors.Is(err, jobs.ErrConflict) {
		t.Fatal("different number spelling", err)
	}
	req.SubjectID = "another-owner"
	if other, err := queue.Enqueue(ctx, req); err != nil || other.ID == active.ID {
		t.Fatal("shared key across accounts", other, err)
	}
}

func TestConcurrentBulkSubmissionKeepsOneResultAcrossCompletion(t *testing.T) {
	ctx := t.Context()
	queue, _ := jobFixture(t)
	if _, err := queue.Enqueue(ctx, jobs.Request{Group: "missing", Kind: bulk.ExportKind, SubjectID: "owner", DedupKey: "shared-key"}); !errors.Is(err, jobs.ErrNotFound) {
		t.Fatal("missing group reported as a key collision", err)
	}
	req := jobs.Request{Group: bulk.Group, Kind: bulk.ExportKind, SubjectID: "owner", DedupKey: "shared-key", Payload: []byte(`{"object":"Lead"}`)}
	first, err := queue.Enqueue(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	active, err := queue.Claim(ctx, []string{bulk.ExportKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	errc := make(chan error, 9)
	for range 8 {
		go func() {
			j, err := queue.Enqueue(ctx, req)
			if err == nil && j.ID != first.ID {
				err = errors.New("concurrent retry created a second run")
			}
			errc <- err
		}()
	}
	go func() { errc <- queue.Finish(ctx, active, jobs.Step{Done: true, Processed: 9}) }()
	for range cap(errc) {
		if err := <-errc; err != nil {
			t.Error(err)
		}
	}
	j, err := queue.Enqueue(ctx, req)
	if err != nil || j.ID != first.ID || j.State != "succeeded" || j.Processed != 9 {
		t.Fatal("lost terminal run", j, err)
	}
	req.DedupKey = ""
	noKey, err := queue.Enqueue(ctx, req)
	if err != nil || noKey.ID == j.ID {
		t.Fatal(noKey, err)
	}
	independent, err := queue.Enqueue(ctx, req)
	if err != nil || independent.ID == noKey.ID {
		t.Fatal("independent export deduplicated", independent, err)
	}
}

func TestWorksheetFailureRetainsHeaderAfterDiscardingInput(t *testing.T) {
	ctx := t.Context()
	queue, _ := jobFixture(t)
	payload := []byte(`{"object":"Note","input":"sheet","batchSize":10,"rows":4,"pages":1,"revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}`)
	if _, err := queue.Enqueue(ctx, jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: "owner", Payload: payload}); err != nil {
		t.Fatal(err)
	}
	j, err := queue.Claim(ctx, []string{bulk.ImportKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if err := queue.Fail(ctx, j, 0, true, jobs.Failure{Code: jobs.FailurePermanent, Row: &jobs.RowFailure{Row: 3}}); err != nil {
		t.Fatal(err)
	}
	history, err := queue.ListOwnedBulkJobs(ctx, "owner", "", 10, 0)
	if err != nil || len(history) != 1 {
		t.Fatal(history, err)
	}
	if position := history[0].RowFailure; position == nil || position.Row != 3 || position.SourceRow != 4 {
		t.Fatalf("worksheet row in owner history: %+v", position)
	}
}
