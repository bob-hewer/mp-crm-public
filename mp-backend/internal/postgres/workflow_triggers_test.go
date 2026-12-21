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
	old := release()
	off, err := f.PublishWorkflow(ctx, f.admin, "daily", d.Revision, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.RunOccurrence(ctx, old); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if len(f.rows()) != 1 {
		t.Fatal("inactive workflow started")
	}
	live, err := f.ResumeWorkflow(ctx, f.admin, "daily", off.Revision, off.PreviousVersion)
	if err != nil {
		t.Fatal(err)
	}
	stale := release()
	off, err = f.PublishWorkflow(ctx, f.admin, "daily", live.Revision, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.ResumeWorkflow(ctx, f.admin, "daily", off.Revision, off.PreviousVersion); err != nil {
		t.Fatal(err)
	}
	if _, err := f.RunOccurrence(ctx, stale); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if len(f.rows()) != 1 {
		t.Fatal("resumed an occurrence from a cancelled schedule")
	}
	if _, err := f.RunOccurrence(ctx, release()); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if len(f.rows()) != 2 {
		t.Fatal("new schedule did not run")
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

func TestWorkflowEventFieldsAndFilters(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	for _, mode := range []string{"any", "all"} {
		f.publish(mode, fmt.Sprintf(`{"label":"Changed","object":"Note","scope":"record",
		 "trigger":{"events":["update"],"fields":["name","qty"],"fieldMode":"%s","filter":{"field":"qty","op":"gt","value":2}},
		 "start":"done","nodes":{"done":{"kind":"end"}}}`, mode))
	}
	f.publish("erased", `{"label":"Erased","object":"Note","scope":"record","trigger":{"events":["purge"]},
		"start":"done","nodes":{"done":{"kind":"end"}}}`)
	row := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Source", "qty": 1})
	for _, values := range []map[string]any{
		{"name": "Filtered", "qty": 2},
		{"qty": 3},
		{"qty": 4, "name": "Both"},
		{"name": "Both", "qty": 4, "due": "2031-02-04T20:00:00Z"},
	} {
		var err error
		row, err = f.Update(ctx, f.admin, "Note", row.ID, records.Change{Version: row.Version, Values: values})
		if err != nil {
			t.Fatal(err)
		}
	}
	f.drain()
	for key, want := range map[string]int{"any": 2, "all": 1, "erased": 0} {
		page, err := f.WorkflowRuns(ctx, f.admin, key, "", 10)
		if err != nil || len(page.Items) != want {
			t.Fatal(key, page, err)
		}
	}
	if err := f.Delete(ctx, f.admin, "Note", row.ID, row.Version); err != nil {
		t.Fatal(err)
	}
	if err := f.Purge(ctx, f.admin, "Note", row.ID, row.Version+1); err != nil {
		t.Fatal(err)
	}
	f.drain()
	page, err := f.WorkflowRuns(ctx, f.admin, "erased", "", 10)
	if err != nil || len(page.Items) != 1 || f.run(page.Items[0].ID).Status != "completed" {
		t.Fatal(page, err)
	}
}

func TestWorkflowReadSignal(t *testing.T) {
	ctx := t.Context()
	r, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"qty":{"type":"integer"}}}`)}})
	q, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, p, q}
	denied := discussionMember(t, r, p, "denied@example.com")
	row := fCreate(t, r, p, "Note", map[string]any{"name": "View", "qty": 2})
	ref := records.Ref{Object: "Note", ID: row.ID}
	other := records.Ref{Object: "Note", ID: fCreate(t, r, p, "Note", map[string]any{"name": "Skip", "qty": 4}).ID}
	before, err := r.EditorPage(ctx, p, "Note", "", nil, "")
	if err != nil || before.Schema.ObserveView {
		t.Fatal(err, before.Schema.ObserveView)
	}
	const definition = `{"label":"Card opened","object":"Note","scope":"record","trigger":{"events":["read"],"filter":{"field":"qty","op":"lt","value":3}},
	"start":"fetch","nodes":{"fetch":{"kind":"read","object":"Note","id":{"ref":"context.id"},"fields":["qty"],"next":"done"},
	"done":{"kind":"end","result":{"ref":"fetch.qty"}}}}`
	f.publish("observe", definition)
	after, err := r.EditorPage(ctx, p, "Note", "", nil, before.ETag)
	if err != nil || after.Unchanged || !after.Schema.ObserveView {
		t.Fatal("editor cache ignored publication", err, after.Unchanged, after.Schema.ObserveView)
	}
	schema, err := r.RecordSchema(ctx, p, "Note")
	if err != nil || !schema.ObserveView {
		t.Fatal(err, schema.ObserveView)
	}
	if _, err := r.Get(ctx, p, ref.Object, ref.ID); err != nil {
		t.Fatal(err)
	}
	if err := r.ObserveRecord(ctx, denied, ref, "denied"); !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) {
		t.Fatal("view with no access", err)
	}
	key := p
	key.KeyID = records.NewID()
	if err := r.ObserveRecord(ctx, key, ref, "integration"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("integration reported a browser view", err)
	}
	if err := r.ObserveRecord(ctx, p, other, "filtered"); err != nil {
		t.Fatal(err)
	}
	runs := func(want int) {
		t.Helper()
		f.drain()
		page, err := r.WorkflowRuns(ctx, p, "", "", 10)
		if err != nil || len(page.Items) != want {
			t.Fatal("expected runs", want, page, err)
		}
		for _, item := range page.Items {
			if run := f.run(item.ID); run.Cause != "read" || run.RecordID != row.ID || run.Status != "completed" || fmt.Sprint(run.Result) != "2" {
				t.Fatal(run)
			}
		}
	}
	runs(0)
	if err := r.ObserveRecord(ctx, p, ref, "opening"); err != nil {
		t.Fatal(err)
	}
	f.publish("second", strings.Replace(definition, `"trigger":{"events":["read"],"filter":{"field":"qty","op":"lt","value":3}}`,
		`"trigger":{"conditions":[{"events":["update"]},{"events":["read"],"filter":{"field":"qty","op":"lt","value":3}},{"events":["read"],"filter":{"field":"name","op":"eq","value":"View"}}]}`, 1))
	if err := r.ObserveRecord(ctx, p, ref, "opening"); err != nil {
		t.Fatal(err)
	}
	if err := r.ObserveRecord(ctx, p, other, "opening"); !errors.Is(err, records.ErrReplayKeyConflict) {
		t.Fatal("reused key for another record", err)
	}
	runs(1)
	if err := r.ObserveRecord(ctx, p, ref, "new-opening"); err != nil {
		t.Fatal(err)
	}
	runs(3)
	if err := r.ObserveRecord(ctx, p, other, "another-opening"); err != nil {
		t.Fatal(err)
	}
	runs(3)
}

func TestWorkflowRelationChanges(t *testing.T) {
	r, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"peer":{"type":"relation"}},"relations":{"peer":{"targets":["Note"]}}}`)}})
	ctx := t.Context()
	q, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r, pool, p, q}
	for _, event := range []string{"relate", "unrelate"} {
		f.publish(event, fmt.Sprintf(`{"label":"Membership","object":"Note","scope":"record","trigger":{"events":["%s"],"relationKey":"peer","targetKey":"Note"},
		"start":"done","nodes":{"done":{"kind":"end"}}}`, event))
	}
	a := fCreate(t, r, p, "Note", map[string]any{"name": "A"})
	b := fCreate(t, r, p, "Note", map[string]any{"name": "B"})
	for _, enable := range []bool{true, false} {
		a, err = r.ChangeLink(ctx, p, "Note", a.ID, "peer", records.Ref{Object: "Note", ID: b.ID}, enable, a.Version)
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		if enable {
			page, err := f.WorkflowRuns(ctx, p, "unrelate", "", 10)
			if err != nil || len(page.Items) != 0 {
				t.Fatal(page, err)
			}
		}
	}
	for _, event := range []string{"relate", "unrelate"} {
		page, err := f.WorkflowRuns(ctx, p, event, "", 10)
		if err != nil || len(page.Items) != 1 || f.run(page.Items[0].ID).RecordID != a.ID {
			t.Fatal(event, page, err)
		}
	}
}

func TestWorkflowExplicitSchedule(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	const once = `{"label":"Once","object":"Note","scope":"object","trigger":{"startAt":"2020-01-01T10:00:00Z"},
	"start":"done","nodes":{"done":{"kind":"end"}}}`
	live := f.publish("once", once)
	j, err := f.queue.Claim(ctx, []string{wf.ScheduleKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.RunOccurrence(ctx, j); err != nil {
		t.Fatal(err)
	}
	f.drain()
	page, err := f.WorkflowRuns(ctx, f.admin, "once", "", 10)
	if err != nil || len(page.Items) != 1 || f.run(page.Items[0].ID).Status != "completed" {
		t.Fatal(page, err)
	}
	if _, err := f.queue.Claim(ctx, []string{wf.ScheduleKind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("one-shot schedule repeated", err)
	}
	off, err := f.PublishWorkflow(ctx, f.admin, "once", live.Revision, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.ResumeWorkflow(ctx, f.admin, "once", off.Revision, off.PreviousVersion); err != nil {
		t.Fatal(err)
	}
	if _, err := f.queue.Claim(ctx, []string{wf.ScheduleKind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("resumed an expired one-shot schedule", err)
	}
	f.publish("interval", strings.Replace(once, `"startAt":`, `"intervalSeconds":3600,"startAt":`, 1))
	var due time.Time
	if err := f.pool.QueryRow(ctx, "SELECT due FROM mpcrm_jobs.jobs WHERE kind=$1 AND state='queued'", wf.ScheduleKind).Scan(&due); err != nil || due.Minute() != 0 || due.Second() != 0 {
		t.Fatal(due, err)
	}
}

func TestWorkflowEventConditions(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("change", `{"label":"One start","object":"Note","scope":"record","trigger":{"conditions":[
		{"events":["update"],"fields":["qty","name"]},
		{"events":["update"],"filter":{"field":"qty","op":"gt","value":2}}
	]},"start":"done","nodes":{"done":{"kind":"end"}}}`)
	row := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "First", "qty": 1})
	for i, step := range []struct {
		values map[string]any
		want   int
	}{
		{map[string]any{"due": "2031-02-04T20:00:00Z"}, 0},
		{map[string]any{"name": "Next"}, 1},
		{map[string]any{"qty": 3}, 2},
		{map[string]any{"due": nil}, 3},
	} {
		var err error
		row, err = f.Update(ctx, f.admin, "Note", row.ID, records.Change{Version: row.Version, Values: step.values})
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		page, err := f.WorkflowRuns(ctx, f.admin, "change", "", 10)
		if err != nil || len(page.Items) != step.want {
			t.Fatalf("step %d: got %d runs, want %d: %v", i, len(page.Items), step.want, err)
		}
	}
}

func TestWorkflowTransitionFilters(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("paid", `{"label":"Newly paid","object":"Note","scope":"record","trigger":{"conditions":[
		{"events":["update"],"beforeFilter":{"field":"name","op":"eq","value":"New"},"filter":{"field":"name","op":"eq","value":"Paid"}},
		{"events":["update"],"beforeFilter":{"field":"qty","op":"eq","value":2},"filter":{"field":"qty","op":"isNull"}},
		{"events":["update"],"beforeFilter":{"field":"qty","op":"isNull"},"filter":{"field":"qty","op":"eq","value":3}}
	]},"start":"done","nodes":{"done":{"kind":"end"}}}`)
	row := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "New", "qty": 1})
	for i, step := range []struct {
		values map[string]any
		want   int
	}{
		{map[string]any{"name": "Paid"}, 1},
		{map[string]any{"qty": 2}, 1},
		{map[string]any{"qty": nil}, 2},
		{map[string]any{"name": "Other"}, 2},
		{map[string]any{"name": "Paid"}, 2},
		{map[string]any{"qty": 3}, 3},
	} {
		var err error
		row, err = f.Update(ctx, f.admin, "Note", row.ID, records.Change{Version: row.Version, Values: step.values})
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		page, err := f.WorkflowRuns(ctx, f.admin, "paid", "", 10)
		if err != nil || len(page.Items) != step.want {
			t.Fatalf("step %d: got %d runs, want %d: %v", i, len(page.Items), step.want, err)
		}
	}
}

func TestWorkflowAssignedResponsibleUser(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`)}})
	if err := r.publishACL(ctx, admin, "Deal", records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{}}); err != nil {
		t.Fatal(err)
	}
	q, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, admin, q}
	view, err := r.RecordSchema(ctx, admin, "Deal")
	if err != nil || view.AssigneeField != "owner" {
		t.Fatal(view.AssigneeField, err)
	}
	f.publish("assigned", `{"label":"New owner","object":"Deal","scope":"record","trigger":{"events":["assigned"]},"start":"done","nodes":{"done":{"kind":"end"}}}`)
	row := fCreate(t, r, admin, "Deal", map[string]any{"name": "First"})
	for _, owner := range []any{admin.SubjectID, nil} {
		row, err = r.Update(ctx, admin, "Deal", row.ID, records.Change{Version: row.Version, Values: map[string]any{"ownerId": owner}})
		if err != nil {
			t.Fatal(err)
		}
	}
	f.drain()
	page, err := f.WorkflowRuns(ctx, admin, "assigned", "", 10)
	if err != nil || len(page.Items) != 1 || f.run(page.Items[0].ID).RecordID != row.ID {
		t.Fatal(page, err)
	}
}

func TestWorkflowConditionsRespectWriterAccess(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"qty":{"type":"integer"}}}`)}})
	q, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, admin, q}
	actor := discussionMember(t, r, admin, "writer@example.com")
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Writer", "key": "writer", "users": []any{map[string]any{"id": actor.SubjectID}}})
	grant := func(read, history []string) {
		t.Helper()
		if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{
			{RoleID: role.ID, Action: "read", Scope: "all", Fields: read},
			{RoleID: role.ID, Action: "read_feed", Scope: "all", Fields: history},
			{RoleID: role.ID, Action: "update", Scope: "all", Fields: []string{"name"}},
		}}); err != nil {
			t.Fatal(err)
		}
	}
	grant(nil, nil)
	row := fCreate(t, r, admin, "Note", map[string]any{"name": "Original"})
	f.publish("guarded", `{"label":"Guarded","object":"Note","scope":"record","trigger":{"conditions":[
		{"events":["update"],"beforeFilter":{"field":"qty","op":"isNull"}},
		{"events":["update"],"filter":{"field":"name","op":"eq","value":"Allowed"}}
	]},"start":"done","nodes":{"done":{"kind":"end"}}}`)
	f.publish("current", `{"label":"Current","object":"Note","scope":"record","trigger":{"events":["update"],"filter":{"field":"qty","op":"isNull"}},"start":"done","nodes":{"done":{"kind":"end"}}}`)
	update := func(name string, before, after int) {
		t.Helper()
		row, err = r.Update(ctx, actor, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"name": name}})
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		for key, want := range map[string]int{"guarded": before, "current": after} {
			page, err := f.WorkflowRuns(ctx, admin, key, "", 10)
			if err != nil || len(page.Items) != want {
				t.Fatalf("%s: %s got %d, want %d: %v", name, key, len(page.Items), want, err)
			}
		}
	}
	update("Readable", 1, 1)
	grant(nil, []string{"name"})
	update("No history", 1, 2)
	grant([]string{"name"}, []string{"name"})
	update("Hidden", 1, 2)
	update("Allowed", 2, 2)
}

func TestWorkflowEventRollback(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	f.publish("notify", `{"label":"Notify","object":"Note","scope":"record","trigger":{"conditions":[
		{"events":["update"]},{"events":["update"],"fields":["name"]}
	]},"start":"done","nodes":{"done":{"kind":"end"}}}`)
	row := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Old"})
	// Fail the final link to the journal, after both a run and its ticket
	// have been prepared. Only this test's disposable database is affected.
	if _, err := f.pool.Exec(ctx, "ALTER TABLE "+workflowRuns+" ADD CONSTRAINT reject_event_link CHECK (cause NOT LIKE 'event:%')"); err != nil {
		t.Fatal(err)
	}
	_, err := f.Update(ctx, f.admin, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"name": "New"}})
	if !errors.Is(err, records.ErrInvalid) {
		t.Fatal("expected a failed journal link", err)
	}
	current, err := f.Get(ctx, f.admin, "Note", row.ID)
	if err != nil || current.Version != row.Version || current.Values["name"] != "Old" {
		t.Fatal(current, err)
	}
	if _, err := f.queue.Claim(ctx, []string{wf.JobKind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("rolled-back ticket", err)
	}
	if page, err := f.WorkflowRuns(ctx, f.admin, "notify", "", 10); err != nil || len(page.Items) != 0 {
		t.Fatal("rolled-back event", page, err)
	}
	if _, err := f.pool.Exec(ctx, "ALTER TABLE "+workflowRuns+" DROP CONSTRAINT reject_event_link"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.Update(ctx, f.admin, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"name": "New"}}); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if page, err := f.WorkflowRuns(ctx, f.admin, "notify", "", 10); err != nil || len(page.Items) != 1 {
		t.Fatal("retry", page, err)
	}
}
