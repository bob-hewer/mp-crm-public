package postgres

import (
	"errors"
	"testing"
	"time"

	"mpcrm/internal/core/jobs"
)

func TestJobsConcurrentScheduleAndGroupRelease(t *testing.T) {
	ctx := t.Context()
	repo, pool := jobFixture(t)
	const kind = "scheduled-export"
	s, err := repo.SaveSchedule(ctx, jobs.Schedule{Group: "mail", Kind: kind, Cron: "0 0 * * *", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_jobs.schedules SET next_run=clock_timestamp()-interval '1 minute' WHERE id=$1`, s.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_jobs.groups SET next_run=clock_timestamp()-interval '1 minute' WHERE id='mail'`); err != nil {
		t.Fatal(err)
	}

	// While one scheduler owns the due schedule, another releases its group.
	held, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Rollback(ctx)
	if _, err = held.Exec(ctx, `SELECT id FROM mpcrm_jobs.schedules WHERE id=$1 FOR UPDATE`, s.ID); err != nil {
		t.Fatal(err)
	}
	if err = repo.Tick(ctx); err != nil {
		t.Fatal(err)
	}
	if err = held.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	// A second schedule becomes due *after* this release. Both actual inserts
	// will be late, but only the first occurrence belonged to the released batch.
	later, err := repo.SaveSchedule(ctx, jobs.Schedule{Group: "mail", Kind: kind, Cron: "0 0 * * *", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_jobs.schedules SET next_run=(SELECT cutoff+interval '1 microsecond' FROM mpcrm_jobs.groups WHERE id='mail') WHERE id=$1`, later.ID); err != nil {
		t.Fatal(err)
	}
	if err = repo.Tick(ctx); err != nil {
		t.Fatal(err)
	}
	j, err := repo.Claim(ctx, []string{kind}, time.Minute)
	if err != nil {
		t.Fatal("overdue scheduled run missed its shared group release", err)
	}
	if j.ScheduleID != s.ID {
		t.Fatalf("released schedule %s, expected earlier occurrence from %s", j.ScheduleID, s.ID)
	}
	if err = repo.Finish(ctx, j, jobs.Step{Done: true}); err != nil {
		t.Fatal(err)
	}
	if _, err = repo.Claim(ctx, []string{kind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("post-cutoff occurrence released early", err)
	}
}
