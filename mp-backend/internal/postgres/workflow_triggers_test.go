package postgres

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	wf "mpcrm/internal/core/workflows"
)

// Two real writers, one connection per tracer. Let the independent writer
// enter the commit queue as soon as the first writer starts a process.
type triggerTrace struct {
	ready, resume               chan struct{}
	independent                 bool
	started, acquired           time.Time
	wait, held                  time.Duration
	starts, underLock, attempts int
	locking, committing         bool
}

func (h *triggerTrace) TraceQueryStart(ctx context.Context, _ *pgx.Conn, query pgx.TraceQueryStartData) context.Context {
	h.locking = query.SQL == changeCommitLock
	h.committing = strings.EqualFold(query.SQL, "commit") || strings.EqualFold(query.SQL, "rollback")
	if h.locking {
		if h.independent && h.started.IsZero() {
			close(h.ready)
			select {
			case <-h.resume:
			case <-ctx.Done():
			}
		}
		h.attempts++
		h.started = time.Now()
	}
	if strings.HasPrefix(query.SQL, "INSERT INTO "+workflowRuns) {
		if h.starts == 0 {
			close(h.resume)
		}
		h.starts++
		if !h.acquired.IsZero() {
			h.underLock++
		}
	}
	return ctx
}

func (h *triggerTrace) TraceQueryEnd(_ context.Context, _ *pgx.Conn, _ pgx.TraceQueryEndData) {
	if h.locking {
		h.acquired = time.Now()
		h.wait += h.acquired.Sub(h.started)
	}
	if h.committing && !h.acquired.IsZero() {
		h.held += time.Since(h.acquired)
		h.acquired = time.Time{}
	}
}

func TestWorkflowTriggerCommitSection(t *testing.T) {
	r, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{"fields":{"due":{"type":"datetime"}}}`)},
		"definition/objects/Memo.json": {Data: []byte(`{}`)},
	})
	queue, err := (&Service{sessionPool: pool}).OpenJobs(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{T: t, RecordRepository: r, pool: pool, admin: p, queue: queue}
	const definitions = 12
	for i := range definitions {
		f.publish(fmt.Sprintf("case%d", i), `{"label":"Reminder","object":"Note","scope":"record",
		 "trigger":{"events":["create"],"dateField":"due"},"start":"done","nodes":{"done":{"kind":"end"}}}`)
	}
	ready, resume := make(chan struct{}), make(chan struct{})
	a := &triggerTrace{ready: ready, resume: resume}
	b := &triggerTrace{ready: ready, resume: resume, independent: true}
	writer := func(h *triggerTrace) *RecordRepository {
		t.Helper()
		config := pool.Config()
		config.ConnConfig.Tracer = h
		db, err := pgxpool.NewWithConfig(t.Context(), config)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(db.Close)
		return (&Service{sessionPool: db}).Records(r.snapshot)
	}
	source, independent := writer(a), writer(b)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := independent.Create(ctx, p, "Memo", records.Change{Values: map[string]any{"name": "Parallel"}})
		done <- err
	}()
	select {
	case <-ready:
	case err := <-done:
		t.Fatal("parallel writer never reached commit", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	row, err := source.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": "Start", "due": "2031-01-03T11:00:00Z"}})
	if err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	// Timings are diagnostic only. The assertion follows statement order.
	t.Logf("%d launches, journal lock held %v (%d attempts), independent writer waited %v and held %v (%d attempts)",
		a.starts, a.held, a.attempts, b.wait, b.held, b.attempts)
	// A serialization retry can repeat preparation, but no attempt may
	// prepare a run after taking the lock. Count committed starts below.
	if a.starts < 2*definitions || a.held == 0 || b.held == 0 {
		t.Fatal("expected both writers to commit and every trigger to start")
	}
	if a.underLock != 0 {
		t.Errorf("%d of %d launches under journal lock", a.underLock, a.starts)
	}
	var starts int
	err = pool.QueryRow(ctx, `SELECT count(*) FROM `+workflowRuns+` r
		JOIN `+recordChanges+` h ON r.cause IN ('event:'||h.event_id||':','date:'||h.event_id||':')
		JOIN mpcrm_jobs.jobs j ON j.payload->>'ID'=r.id::text
		WHERE h.record_id=$1`, row.ID).Scan(&starts)
	if err != nil || starts != 2*definitions {
		t.Fatal("expected one queued run per trigger for the committed event", starts, err)
	}

	// A decode error in the subscriber batch must abort the record change
	// even though the preceding reads and the actual edit already succeeded.
	malformedID := records.NewID()
	err = r.run(ctx, p, func(tx *recordTx) error {
		writer := RecordRepository{transaction: tx}
		if _, err := writer.Create(ctx, p, "Note", records.Change{ID: malformedID, Values: map[string]any{"name": "Bad process"}}); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "UPDATE "+workflowVersions+" SET definition=jsonb_set(definition,'{label}','false') WHERE key='case0'")
		return err
	})
	if err == nil || !strings.Contains(err.Error(), "unmarshal bool") {
		t.Fatal("expected a failed definition read", err)
	}
	if _, err := r.Get(ctx, p, "Note", malformedID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("record survived a failed subscriber batch", err)
	}
}

func TestWorkflowEventSuppressionAndRescheduledDate(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("copy", `{"label":"Copy once","scope":"record","object":"Note","trigger":{"events":["create"]},"suppressTriggers":true,
 "start":"add","nodes":{"add":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"literal":"Copy"}}}]}}}`)
	f.publish("alarm", `{"label":"Remind","scope":"record","object":"Note","trigger":{"dateField":"due"},"start":"done","nodes":{"done":{"kind":"end"}}}`)
	command := records.Change{Values: map[string]any{"name": "Source", "due": time.Now().UTC().Add(time.Hour).Truncate(time.Second).Format(time.RFC3339)}}
	row, err := f.Create(ctx, f.admin, "Note", command)
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	if rows := f.rows(); len(rows) != 2 {
		t.Fatal("expected one derived record", rows)
	}
	count := func(process, status string, n int) {
		t.Helper()
		var seen int
		if err := f.pool.QueryRow(ctx, "SELECT count(*) FROM "+workflowRuns+" WHERE key=$1 AND status=$2", process, status).Scan(&seen); err != nil || seen != n {
			t.Fatal(process, status, seen, err)
		}
	}
	count("copy", "completed", 1)
	count("alarm", "pending", 1)
	if _, err := f.Update(ctx, f.admin, "Note", row.ID, records.Change{Version: 1, Values: map[string]any{"due": "2022-01-03T11:00:00Z"}}); err != nil {
		t.Fatal(err)
	}
	f.drain()
	count("alarm", "cancelled", 1)
	count("alarm", "completed", 1)
	count("alarm", "pending", 0)
}

func TestWorkflowScheduleFencedClaimAndDeactivation(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	d := f.publish("daily", `{"label":"Scheduled","object":"Note","scope":"object","trigger":{"cron":"30 9 * * *","zone":"Europe/Moscow"},
 "start":"add","nodes":{"add":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"literal":"Daily"}}}]}}}`)
	release := func() jobs.Job {
		t.Helper()
		if _, err := f.pool.Exec(ctx, "UPDATE mpcrm_jobs.jobs SET due=now() WHERE kind=$1 AND state='queued'", wf.ScheduleKind); err != nil {
			t.Fatal(err)
		}
		j, err := f.queue.Claim(ctx, []string{wf.ScheduleKind}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		return j
	}
	if _, err := f.queue.Claim(ctx, []string{wf.ScheduleKind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("cron ran before due", err)
	}
	j := release()
	if _, err := f.RunOccurrence(ctx, j); err != nil {
		t.Fatal(err)
	}
	if _, err := f.RunOccurrence(ctx, j); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal("stale worker", err)
	}
	f.drain()
	if len(f.rows()) != 1 {
		t.Fatal(f.rows())
	}
	if _, err := f.PublishWorkflow(ctx, f.admin, "daily", d.Revision, false); err != nil {
		t.Fatal(err)
	}
	if _, err := f.RunOccurrence(ctx, release()); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if len(f.rows()) != 1 {
		t.Fatal("inactive workflow started")
	}
}

func TestWorkflowRejectsStaleDraftAndInvalidPublication(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	orig := f.publish("save", noteChild)
	bad := orig
	bad.Definition.Start = "missing"
	draft, err := f.SaveWorkflow(ctx, f.admin, "save", bad)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.SaveWorkflow(ctx, f.admin, "save", orig); !errors.Is(err, records.ErrConflict) {
		t.Fatal("stale edit", err)
	}
	if _, err := f.PublishWorkflow(ctx, f.admin, "save", draft.Revision, true); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("invalid publication", err)
	}
	saved, err := f.WorkflowDraft(ctx, f.admin, "save")
	if err != nil || saved.Published != orig.Revision || saved.Revision != draft.Revision {
		t.Fatal("active definition was changed", err)
	}
}
