package postgres

import (
	"errors"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
)

func TestTrashRetentionSchedule(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{}`)},
		"definition/objects/Entry.json":  {Data: []byte(`{"fields":{"folder":{"type":"relation","settings":{"required":true}}},"relations":{"folder":{"targets":["Folder"]}}}`)},
	})
	q, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := q.EnsureTrashRetention(ctx); err != nil {
			t.Fatal(err)
		}
	}
	schedules, err := q.Schedules(ctx)
	if err != nil || len(schedules) != 1 || schedules[0].SubjectID != "" || schedules[0].Kind != TrashRetentionKind || schedules[0].Cron != "0 3 * * *" || schedules[0].Timezone != "UTC" || !schedules[0].Enabled {
		t.Fatal(schedules, err)
	}
	run := func() jobs.Job {
		t.Helper()
		if _, err := pool.Exec(ctx, "UPDATE mpcrm_jobs.schedules SET next_run=now()-interval '2 days' WHERE id=$1", schedules[0].ID); err != nil {
			t.Fatal(err)
		}
		if err := q.EnsureTrashRetention(ctx); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			if err := q.Tick(ctx); err != nil {
				t.Fatal(err)
			}
		}
		j, err := q.Claim(ctx, []string{TrashRetentionKind}, time.Minute)
		if err != nil || j.ScheduleID != schedules[0].ID {
			t.Fatal(j, err)
		}
		return j
	}
	folder := func(name string) records.Row { return fCreate(t, repo, p, "Folder", map[string]any{"name": name}) }
	blocked, fresh, restored, active := folder("blocked"), folder("fresh"), folder("restored"), folder("active")
	child := fCreate(t, repo, p, "Entry", map[string]any{"name": "child", "folderId": blocked.ID})
	if err := repo.Delete(ctx, p, "Entry", child.ID, child.Version); err != nil {
		t.Fatal(err)
	}
	trash := func(row records.Row) {
		t.Helper()
		if err := repo.Delete(ctx, p, "Folder", row.ID, row.Version); err != nil {
			t.Fatal(err)
		}
	}
	trash(blocked)
	trash(fresh)
	trash(restored)
	for range retentionPageSize + 1 {
		trash(folder("old"))
	}
	if _, err := pool.Exec(ctx, "UPDATE "+lifecycle+" SET deleted_at=CASE WHEN id=$1 THEN now()-interval '2399 hours' ELSE now()-interval '2400 hours' END WHERE deleted_at IS NOT NULL AND id<>$2", fresh.ID, child.ID); err != nil {
		t.Fatal(err)
	}
	j := run()
	invalid := j
	invalid.SubjectID = p.SubjectID
	if _, err := repo.RunTrashRetention(ctx, invalid); !errors.Is(err, jobs.ErrPermanent) {
		t.Fatal(err)
	}
	// Re-trashing a restored row starts a fresh retention window, even
	// when the worker had already claimed the old schedule occurrence.
	live, err := repo.Restore(ctx, p, "Folder", restored.ID, restored.Version+1)
	if err != nil {
		t.Fatal(err)
	}
	trash(live)
	step, err := repo.RunTrashRetention(ctx, j)
	if err != nil || !step.Committed || step.Done || len(step.Checkpoint) == 0 {
		t.Fatal(step, err)
	}
	if _, err := repo.RunTrashRetention(ctx, j); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal(err)
	}
	next, err := q.Claim(ctx, []string{TrashRetentionKind}, time.Minute)
	if err != nil || next.ID != j.ID {
		t.Fatal(next, err)
	}
	final, err := repo.RunTrashRetention(ctx, next)
	if err != nil || !final.Done || !final.Committed || final.Processed+step.Processed != retentionPageSize+1 {
		t.Fatal(final, err)
	}
	if _, err := q.Claim(ctx, []string{TrashRetentionKind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal(err)
	}
	remaining, err := repo.ListTrash(ctx, p, "Folder", records.ListOptions{Limit: 100})
	if err != nil || len(remaining) != 3 {
		t.Fatal(remaining, err)
	}
	if _, err := repo.Get(ctx, p, "Folder", active.ID); err != nil {
		t.Fatal(err)
	}
	if err := repo.Purge(ctx, p, "Entry", child.ID, child.Version+1); err != nil {
		t.Fatal(err)
	}
	after, err := repo.RunTrashRetention(ctx, run())
	if err != nil || !after.Done || after.Processed != 1 {
		t.Fatal(after, err)
	}
	if _, err := repo.GetTrash(ctx, p, "Folder", blocked.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	for _, r := range []records.Row{fresh, restored} {
		if _, err := repo.GetTrash(ctx, p, "Folder", r.ID); err != nil {
			t.Fatal(err)
		}
	}
}

func TestTrashRetentionPreservesLastRequiredMember(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{}`)},
		"definition/objects/Entry.json":  {Data: []byte(`{"fields":{"folders":{"type":"relation_many","settings":{"required":true}}},"relations":{"folders":{"targets":["Folder"]}}}`)},
	})
	a := fCreate(t, repo, p, "Folder", map[string]any{"name": "a"})
	b := fCreate(t, repo, p, "Folder", map[string]any{"name": "b"})
	child := fCreate(t, repo, p, "Entry", map[string]any{"name": "child", "folders": []any{map[string]any{"id": a.ID}, map[string]any{"id": b.ID}}})
	if err := repo.Delete(ctx, p, "Entry", child.ID, child.Version); err != nil {
		t.Fatal(err)
	}
	items := []records.VersionedID{{ID: a.ID, Version: a.Version}, {ID: b.ID, Version: b.Version}}
	if _, err := repo.ApplyBatch(ctx, p, "Folder", records.BatchCommand{Mode: "atomic", Action: "delete", Items: items}); err != nil {
		t.Fatal(err)
	}
	items[0].Version++
	items[1].Version++
	if _, err := repo.ApplyBatch(ctx, p, "Folder", records.BatchCommand{Mode: "atomic", Action: "purge", Items: items, Confirm: true}); !errors.Is(err, records.ErrInUse) {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "UPDATE "+lifecycle+" SET deleted_at=now()-interval '101 days' WHERE id IN ($1,$2)", a.ID, b.ID); err != nil {
		t.Fatal(err)
	}
	err := repo.run(ctx, p, func(tx *recordTx) error {
		step, err := tx.retentionPage(time.Now(), retentionCursor{})
		if err == nil && step.Processed != 1 {
			t.Fatal(step)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	remaining, err := repo.ListTrash(ctx, p, "Folder", records.ListOptions{Limit: 10})
	if err != nil || len(remaining) != 1 || remaining[0].ID != min(a.ID, b.ID) {
		t.Fatal(remaining, err)
	}
	if err := repo.Purge(ctx, p, "Folder", remaining[0].ID, remaining[0].Version); !errors.Is(err, records.ErrInUse) {
		t.Fatal(err)
	}
}

func TestEmptyTrashFreezesRows(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	q, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	add := func() records.Row {
		t.Helper()
		row := fCreate(t, repo, p, "Note", map[string]any{"name": "discard"})
		if err := repo.Delete(ctx, p, "Note", row.ID, row.Version); err != nil {
			t.Fatal(err)
		}
		return row
	}
	empty, err := repo.EmptyTrash(ctx, p, "Note")
	if err != nil || empty.State != "succeeded" || empty.Total != 0 || empty.JobID != "" {
		t.Fatal(empty, err)
	}
	add()
	add()
	out, err := repo.EmptyTrash(ctx, p, "Note")
	if err != nil || out.Total != 2 || out.State != "queued" || out.Action != "purge" {
		t.Fatal(out, err)
	}
	later := add()
	j, err := q.Claim(ctx, []string{BatchJobKind}, time.Minute)
	if err != nil || j.ID != out.JobID {
		t.Fatal(j, err)
	}
	step, err := repo.RunRecordBatch(ctx, j)
	if err != nil || !step.Done || step.Processed != 2 {
		t.Fatal(step, err)
	}
	remaining, err := repo.ListTrash(ctx, p, "Note", records.ListOptions{Limit: 100})
	if err != nil || len(remaining) != 1 || remaining[0].ID != later.ID {
		t.Fatal(remaining, err)
	}
	if _, err := repo.EmptyTrash(ctx, p, "Role"); !errors.Is(err, records.ErrInUse) {
		t.Fatal(err)
	}
	if _, err := repo.EmptyTrash(ctx, p, "User"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
}
