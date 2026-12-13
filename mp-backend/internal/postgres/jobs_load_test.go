package postgres

import (
	"errors"
	"testing"

	testmetadata "mpcrm/internal/testutil/metadata"
)

func TestLoadJobsRequiresExplicitServiceMigration(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	db := &Service{sessionPool: pool}
	requiresMigration := func() {
		t.Helper()
		if repo, err := db.LoadJobs(ctx); repo != nil || !errors.Is(err, ErrServiceMigrationRequired) {
			t.Fatalf("want explicit migration, got %v", err)
		}
	}
	requiresMigration()
	var absent bool
	if err := pool.QueryRow(ctx, `SELECT to_regnamespace('mpcrm_jobs') IS NULL`).Scan(&absent); err != nil || !absent {
		t.Fatal("load installed the job schema", err)
	}
	queue, err := db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	requiresMigration()
	if err := queue.EnsureTrashRetention(ctx); err != nil {
		t.Fatal(err)
	}
	if err := queue.EnsureRecordMaintenance(ctx); err != nil {
		t.Fatal(err)
	}
	if err := queue.EnsureUploadCleanup(ctx); err != nil {
		t.Fatal(err)
	}
	requiresMigration()
	if err := queue.EnsureAttachmentPlacement(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE mpcrm_jobs.schedules SET next_run='2020-01-01 00:00:00+00'`); err != nil {
		t.Fatal(err)
	}
	ready, err := db.LoadJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if schedules, err := ready.Schedules(ctx); err != nil || len(schedules) != 5 {
		t.Fatal(schedules, err)
	}
	var count int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_jobs.schedules WHERE next_run='2020-01-01 00:00:00+00'`).Scan(&count); err != nil || count != 5 {
		t.Fatal("load changed the next maintenance run", count, err)
	}
	if _, err := pool.Exec(ctx, `UPDATE mpcrm_jobs.schedules SET enabled=false WHERE id=$1`, placementSchedule); err != nil {
		t.Fatal(err)
	}
	if _, err := db.LoadJobs(ctx); err == nil || errors.Is(err, ErrServiceMigrationRequired) {
		t.Fatal("malformed system schedule treated as pending migration", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE mpcrm_jobs.schedules SET enabled=true; ALTER TABLE mpcrm_jobs.jobs DROP COLUMN row_failure`); err != nil {
		t.Fatal(err)
	}
	requiresMigration()
	if _, err := pool.Exec(ctx, `SELECT row_failure FROM mpcrm_jobs.jobs LIMIT 0`); err == nil {
		t.Fatal("load applied job migrations")
	}
	if _, err := db.OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := db.LoadJobs(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM mpcrm_jobs.queues WHERE group_id='mail'`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.LoadJobs(ctx); err == nil || errors.Is(err, ErrServiceMigrationRequired) {
		t.Fatal("lost queue treated as pending migration", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO mpcrm_jobs.queues(group_id) VALUES('mail'); DROP TABLE mpcrm_jobs.results`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.LoadJobs(ctx); err == nil || errors.Is(err, ErrServiceMigrationRequired) {
		t.Fatal("lost job results treated as pending migration", err)
	}
}
