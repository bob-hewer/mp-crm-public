package postgres

import (
	"errors"
	"testing"

	"mpcrm/internal/core/records"
)

func TestTaskBoardCustomStage(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	create := func(object string, values map[string]any) records.Row {
		return fCreate(t, f.RecordRepository, f.admin, object, values)
	}
	b := create("TaskBoard", map[string]any{"name": "Delivery"})
	other := create("TaskBoard", map[string]any{"name": "Review"})
	task := create("Task", map[string]any{"name": "Draft"})
	first := create("TaskStage", map[string]any{"name": "Check", "boardId": b.ID})
	second := create("TaskStage", map[string]any{"name": "Confirm", "boardId": b.ID, "outcome": "open"})
	last := create("TaskStage", map[string]any{"name": "Released", "boardId": b.ID, "outcome": "completed"})
	update := func(values map[string]any) (records.Row, error) {
		return f.Update(ctx, f.admin, "Task", task.ID, records.Change{Version: task.Version, Values: values})
	}
	for _, values := range []map[string]any{{"boardId": b.ID}, {"boardId": other.ID, "stageId": first.ID}, {"boardId": b.ID, "stageId": first.ID, "status": "completed"}} {
		if _, err := update(values); !errors.Is(err, records.ErrInvalid) {
			t.Fatal(values, err)
		}
	}
	for _, stage := range []records.Row{first, second, last} {
		row, err := update(map[string]any{"boardId": b.ID, "stageId": stage.ID})
		if err != nil || row.Values["stageId"] != stage.ID || row.Values["boardId"] != b.ID {
			t.Fatal(row, err)
		}
		task = row
		if err := f.Delete(ctx, f.admin, "TaskStage", stage.ID, stage.Version); err == nil {
			t.Fatal("deleted an occupied column")
		}
	}
	if task.Values["status"] != "completed" || task.Values["completedAt"] == nil {
		t.Fatal(task)
	}
	row, err := update(map[string]any{"boardId": other.ID})
	if err != nil || row.Values["stageId"] != nil {
		t.Fatal(row, err)
	}
}
