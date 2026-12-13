package postgres

import (
	"bytes"
	"encoding/json"
	"errors"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/records"
)

func TestSheetSnapshotVersionsAndCleanup(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	queue, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	svc := bulk.New(r)
	create := func(name string) records.Row {
		t.Helper()
		row, err := r.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": name}})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	assertStaged := func(id string, want bool) {
		t.Helper()
		var staged bool
		if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM `+recordSelections+` WHERE job_id=$1)`, id).Scan(&staged); err != nil || staged != want {
			t.Fatal("sheet selection cleanup", staged, err)
		}
	}
	enqueue := func() jobs.Job {
		t.Helper()
		j, err := svc.SubmitSheetExport(ctx, p, json.RawMessage(`{"object":"Note","format":"csv","columns":[{"field":"name","header":"Name"}]}`), "")
		if err != nil {
			t.Fatal(err)
		}
		assertStaged(j.ID, true)
		return j
	}
	claim := func(want jobs.Job) jobs.Job {
		t.Helper()
		j, err := queue.Claim(ctx, []string{bulk.ExportKind}, time.Minute)
		if err != nil || j.ID != want.ID {
			t.Fatal(j, err)
		}
		return j
	}
	original := create("included")
	submitted := enqueue()
	create("excluded")
	active := claim(submitted)
	step, err := svc.Export(ctx, active)
	if err != nil || !step.Done || step.Processed != 1 {
		t.Fatal(step, err)
	}
	if err = queue.Finish(ctx, active, step); err != nil {
		t.Fatal(err)
	}
	assertStaged(active.ID, false)
	var buf bytes.Buffer
	if _, err = svc.WriteSheetExport(ctx, p, active.ID, &buf); err != nil || buf.String() != "\ufeffName\r\nincluded\r\n" {
		t.Fatal(buf.String(), err)
	}
	stale := enqueue()
	if _, err = r.Update(ctx, p, "Note", original.ID, records.Change{Version: original.Version, Values: map[string]any{"name": "new version"}}); err != nil {
		t.Fatal(err)
	}
	active = claim(stale)
	if _, err = svc.Export(ctx, active); !errors.Is(err, jobs.ErrPermanent) || !errors.Is(err, records.ErrConflict) {
		t.Fatal("changed snapshot accepted", err)
	}
	if err = queue.Fail(ctx, active, 0, true, jobs.Failure{Code: jobs.FailurePermanent}); err != nil {
		t.Fatal(err)
	}
	assertStaged(active.ID, false)
	pending := enqueue()
	if _, err = queue.CancelOwnedJob(ctx, pending.ID, p.SubjectID); err != nil {
		t.Fatal(err)
	}
	assertStaged(pending.ID, false)
}
