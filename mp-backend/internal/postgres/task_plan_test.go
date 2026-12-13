package postgres

import (
	"errors"
	"testing"
	"time"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestTaskPlanAtomicPreviewAndWorkspace(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	note := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Context"})
	list := fCreate(t, f.RecordRepository, f.admin, "TaskList", map[string]any{"name": "Sprint"})
	first := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Plan", "assigneeId": f.admin.SubjectID, "start": "2026-03-01T10:00:00Z", "end": "2026-03-01T11:00:00Z"})
	second := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Part", "parentTaskId": first.ID, "start": "2026-03-01T10:00:00Z", "end": "2026-03-01T11:00:00Z"})
	inbox := tasks.Query{Scope: "inbox"}
	page, err := f.TaskWorkspace(ctx, f.admin, inbox)
	if err != nil || len(page.Items) != 1 || len(page.Unseen) != 1 || page.Items[0].ID != first.ID {
		t.Fatal(page, err)
	}
	if err := f.TaskSeen(ctx, f.admin, first.ID, first.Version); err != nil {
		t.Fatal(err)
	}
	if page, err = f.TaskWorkspace(ctx, f.admin, inbox); err != nil || len(page.Unseen) != 0 {
		t.Fatal(page, err)
	}
	root := records.Ref{Object: "Note", ID: note.ID}
	if err = f.TaskContext(ctx, f.admin, first.ID, first.Version, root, false); err != nil {
		t.Fatal(err)
	}
	page, err = f.TaskWorkspace(ctx, f.admin, tasks.Query{Scope: "context", Object: "Note", ID: note.ID})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != first.ID {
		t.Fatal(page, err)
	}
	change := []tasks.Edit{
		{ID: first.ID, Version: first.Version, Values: map[string]any{"listId": list.ID, "start": "2026-03-01T10:30:00Z"}},
		{ID: second.ID, Version: second.Version, Values: map[string]any{"listId": list.ID, "start": "2026-03-01T10:30:00Z"}},
	}
	if _, err = f.TaskPlan(ctx, f.admin, change[:1], true); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
	if page, err = f.TaskPlan(ctx, f.admin, change, true); err != nil || len(page.Items) != 2 || page.Items[1].Values["listId"] != list.ID {
		t.Fatal(page, err)
	}
	if row, err := f.Get(ctx, f.admin, "Task", first.ID); err != nil || row.Version != first.Version {
		t.Fatal(row, err)
	}
	if page, err = f.TaskPlan(ctx, f.admin, change, false); err != nil || len(page.Items) != 2 {
		t.Fatal(page, err)
	}
	if _, err = f.TaskPlan(ctx, f.admin, change, false); !errors.Is(err, records.ErrConflict) {
		t.Fatal("stale plan", err)
	}
	if page, err = f.TaskWorkspace(ctx, f.admin, tasks.Query{Scope: "list", ID: list.ID}); err != nil || len(page.Items) != 2 {
		t.Fatal(page, err)
	}
}

func TestTaskRecurrenceReminderAndRecovery(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	due := now.Add(-25 * time.Hour)
	tag := fCreate(t, f.RecordRepository, f.admin, "TaskTag", map[string]any{"name": "Sales"})
	note := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "A"})
	base := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Check", "tags": []any{map[string]any{"id": tag.ID}}, "deadline": due.Format(time.RFC3339), "assigneeId": f.admin.SubjectID,
		"repeat": "day", "repeatZone": "UTC", "repeatUntil": now.Format(time.RFC3339), "reminderMinutes": 5})
	if err := f.TaskContext(ctx, f.admin, base.ID, base.Version, records.Ref{Object: "Note", ID: note.ID}, false); err != nil {
		t.Fatal(err)
	}
	restarted := (&Service{sessionPool: f.pool}).Records(f.snapshot)
	for range 8 {
		j, err := f.queue.Claim(ctx, []string{TaskJobKind}, time.Minute)
		if errors.Is(err, jobs.ErrEmpty) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		step, err := restarted.RunTaskJob(ctx, j)
		if err != nil || !step.Committed {
			t.Fatal(step, err)
		}
		if _, err := restarted.RunTaskJob(ctx, j); err == nil {
			t.Fatal("duplicate completion accepted")
		}
	}
	rows, err := f.List(ctx, f.admin, "Task", records.ListOptions{Limit: 10})
	if err != nil || len(rows) != 2 {
		t.Fatal(rows, err)
	}
	for _, row := range rows {
		if row.ID != base.ID && row.Values["deadline"] != due.Add(24*time.Hour).Format(time.RFC3339) {
			t.Fatal(row)
		}
	}
	page, err := restarted.TaskWorkspace(ctx, f.admin, tasks.Query{Scope: "context", Object: "Note", ID: note.ID})
	if err != nil || len(page.Items) != 2 {
		t.Fatal("missing repeated context", err)
	}
	for _, item := range page.Items {
		tags, _ := item.Values["tags"].([]any)
		if len(tags) != 1 || tags[0].(map[string]any)["id"] != tag.ID {
			t.Fatal("missing repeated tag", item.ID)
		}
	}
	var reminders int
	if err = f.pool.QueryRow(ctx, "SELECT count(*) FROM "+recordInbox+" WHERE category='task_reminder'").Scan(&reminders); err != nil || reminders != 2 {
		t.Fatal(reminders, err)
	}
}

func TestTaskBoardCompletionAndCapacity(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	board := fCreate(t, f.RecordRepository, f.admin, "TaskBoard", map[string]any{"name": "Delivery", "wipLimit": 1, "requireOutcome": true})
	first := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Prepare", "boardId": board.ID})
	second := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Inspect", "boardId": board.ID})
	type result struct {
		row records.Row
		err error
	}
	attempts := make(chan result, 2)
	for _, task := range []records.Row{first, second} {
		go func() {
			item, err := f.Update(ctx, f.admin, "Task", task.ID, records.Change{Version: task.Version, Values: map[string]any{"status": "in_progress"}})
			attempts <- result{item, err}
		}()
	}
	a, b := <-attempts, <-attempts
	if a.err != nil {
		a, b = b, a
	}
	if a.err != nil || !errors.Is(b.err, records.ErrInvalid) {
		t.Fatal(a, b)
	}
	if _, err := f.Update(ctx, f.admin, "Task", a.row.ID, records.Change{Version: a.row.Version, Values: map[string]any{"status": "completed"}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("missing outcome", err)
	}
	if _, err := f.Update(ctx, f.admin, "Task", a.row.ID, records.Change{Version: a.row.Version, Values: map[string]any{"status": "completed", "outcome": "Delivered"}}); err != nil {
		t.Fatal(err)
	}
}

func TestTaskAfterCompletionAndObsoleteJobs(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	due := time.Now().UTC().Truncate(time.Second).Add(-48 * time.Hour)
	row := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Report", "deadline": due.Format(time.RFC3339), "repeat": "day", "repeatZone": "UTC"})
	row, err := f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version, Values: map[string]any{"afterCompletion": true}})
	if err != nil {
		t.Fatal(err)
	}
	job, err := f.queue.Claim(ctx, []string{TaskJobKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.RunTaskJob(ctx, job); err != nil {
		t.Fatal(err)
	}
	if rows, err := f.List(ctx, f.admin, "Task", records.ListOptions{Limit: 10}); err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	if row, err = f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version, Values: map[string]any{"status": "completed"}}); err != nil {
		t.Fatal(err)
	}
	var next time.Time
	if err = f.pool.QueryRow(ctx, "SELECT next_at FROM "+taskState+" WHERE id=$1", row.ID).Scan(&next); err != nil || next.Before(due.Add(72*time.Hour)) {
		t.Fatal(next, err)
	}
	if _, err = f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version, Values: map[string]any{"reminderMinutes": 15}}); err != nil {
		t.Fatal(err)
	}
	var same time.Time
	if err = f.pool.QueryRow(ctx, "SELECT next_at FROM "+taskState+" WHERE id=$1", row.ID).Scan(&same); err != nil || !same.Equal(next) {
		t.Fatal("completion anchor changed", same, next, err)
	}
}

func TestTaskPreviewRejectsInvalidRecurrence(t *testing.T) {
	f := workflowDB(t)
	row := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Review", "deadline": "2028-04-04T11:00:00Z"})
	edit := tasks.Edit{ID: row.ID, Version: row.Version, Values: map[string]any{"repeat": "day", "repeatZone": "Invalid/Zone"}}
	if _, err := f.TaskPlan(t.Context(), f.admin, []tasks.Edit{edit}, true); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("invalid preview", err)
	}
}
