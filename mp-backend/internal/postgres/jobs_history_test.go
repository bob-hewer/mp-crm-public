package postgres

import (
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"testing"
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
