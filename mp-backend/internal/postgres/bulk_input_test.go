package postgres

import (
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/records"
)

func TestBulkStreamImportReplaysWithoutRestagingPages(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"detail":{"type":"long_text"}}}`)}})
	jr, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	svc := bulk.New(repo)
	// Both rows are valid on their own but exceed a megabyte together.
	row := func(name string) string {
		return `{"values":{"name":"` + name + `","detail":"` + strings.Repeat("x", 550<<10) + `"}}`
	}
	src := row("first") + "\n" + row("second")
	submit := func(input string) (jobs.Job, error) {
		return svc.SubmitStream(ctx, p, "Note", 100, "client-stream", strings.NewReader(input))
	}
	j, err := submit(src)
	if err != nil {
		t.Fatal(err)
	}
	repeat, err := submit(src)
	if err != nil || repeat.ID != j.ID {
		t.Fatal(repeat, err)
	}
	if _, err = submit(row("different")); !errors.Is(err, jobs.ErrConflict) {
		t.Fatal(err)
	}
	count := func(want int) {
		t.Helper()
		var n int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_jobs.import_pages WHERE job_id=$1`, j.ID).Scan(&n); err != nil || n != want {
			t.Fatal(n, err)
		}
	}
	count(2)
	for i := range 2 {
		active, err := jr.Claim(ctx, []string{bulk.ImportKind}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if len(active.Payload) > 1024 || bulk.ValidateRequest(bulk.ImportKind, active.Payload) == nil {
			t.Fatal("public input descriptor or oversized claim")
		}
		step, err := svc.Import(ctx, active)
		if err != nil || step.Processed != 1 || step.Done != (i == 1) {
			t.Fatal(step, err)
		}
		if !step.Committed {
			t.Fatal("returned uncommitted import step")
		}
		if _, err = svc.Import(ctx, active); !errors.Is(err, jobs.ErrLeaseLost) {
			t.Fatal("old streamed lease replay", err)
		}
		summary, err := jr.GetJob(ctx, j.ID)
		if err != nil || summary.Processed != int64(i+1) {
			t.Fatal(summary, err)
		}
		if i == 0 {
			count(2)
		}
	}
	count(0)
	again, err := submit(src)
	if err != nil || again.ID != j.ID || again.State != "succeeded" || again.Processed != 2 {
		t.Fatal("terminal stream replay lost its original result", again, err)
	}
	count(0)
	if _, err := submit(row("changed")); !errors.Is(err, jobs.ErrConflict) {
		t.Fatal("different stream replayed", err)
	}
	if _, err := svc.SubmitStream(ctx, p, "Note", 1, "client-stream", strings.NewReader(src)); !errors.Is(err, jobs.ErrConflict) {
		t.Fatal("different batch size replayed", err)
	}
	var payload json.RawMessage
	if err = pool.QueryRow(ctx, `SELECT payload FROM mpcrm_jobs.jobs WHERE id=$1`, j.ID).Scan(&payload); err != nil || string(payload) != "{}" {
		t.Fatal(string(payload), err)
	}
	rows, err := repo.List(ctx, p, "Note", records.ListOptions{Limit: 100})
	if err != nil || len(rows) != 2 {
		t.Fatal(len(rows), err)
	}
	for _, r := range rows {
		detail, ok := r.Values["detail"].(string)
		if !ok || len(detail) != 550<<10 {
			t.Fatal("truncated import", r.ID)
		}
	}
	if _, err = repo.Create(ctx, p, "Note", records.Change{ID: rows[0].ID, Values: map[string]any{"name": "duplicate"}}); !errors.Is(err, records.ErrConflict) {
		t.Fatal(err)
	}
}

func TestBulkImportRejectsIncompleteSpoolBeforeVisibility(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	if _, err := (&Service{sessionPool: pool}).OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	req := jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: p.SubjectID, Payload: json.RawMessage(`{"input":"ndjson"}`)}
	for _, end := range []error{io.ErrUnexpectedEOF, io.EOF} {
		calls := 0
		next := func() (json.RawMessage, error) {
			calls++
			if calls == 1 {
				return json.RawMessage(`[{"name":"incomplete spool"}]`), nil
			}
			return nil, end
		}
		_, err := repo.StageBulkImport(ctx, p, "Note", req, 2, next)
		if err == nil {
			t.Fatal("incomplete spool enqueued", end)
		}
		var n int
		if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM mpcrm_jobs.jobs)+(SELECT count(*) FROM mpcrm_jobs.import_pages)`).Scan(&n); err != nil || n != 0 {
			t.Fatal("partial run survived", n, err)
		}
	}
}
