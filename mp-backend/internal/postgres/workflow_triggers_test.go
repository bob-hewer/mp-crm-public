package postgres

import (
	"errors"
	"testing"
	"time"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	wf "mpcrm/internal/core/workflows"
)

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
