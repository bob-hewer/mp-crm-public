package postgres

import (
	"encoding/json"
	"errors"
	"testing"

	"mpcrm/internal/core/expressions"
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

// Exercise the shared relation validator directly. The board and state
// predicates must apply to the same predecessor, even across task boards.
func TestTaskRelatedPredicateOnStageEntry(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, nil)
	add := func(object string, values map[string]any) string {
		t.Helper()
		return fCreate(t, repo, admin, object, values).ID
	}
	recording := add("TaskBoard", map[string]any{"name": "Recording"})
	mixing := add("TaskBoard", map[string]any{"name": "Mixing"})
	start := add("TaskStage", map[string]any{"name": "Rough mix", "boardId": mixing})
	final := add("TaskStage", map[string]any{"name": "Final mix", "boardId": mixing})
	other := add("Task", map[string]any{"name": "Artwork"})
	for _, tc := range []struct {
		state, stage string
		block        bool
	}{
		{"open", start, false},
		{"open", final, true},
		{"cancelled", final, true},
		{"completed", final, false},
	} {
		vocal := add("Task", map[string]any{"name": "Vocals", "boardId": recording, "status": tc.state})
		task := add("Task", map[string]any{
			"name": "Mix", "boardId": mixing, "stageId": tc.stage,
			"predecessors": []any{map[string]any{"id": vocal}, map[string]any{"id": other}},
		})
		err := repo.run(ctx, admin, func(tx *recordTx) error {
			gate, err := expressions.BindPredicate(tx.cat, "Task", "", []json.RawMessage{
				json.RawMessage(`{"field":"stage","op":"has","value":"` + final + `"}`),
			})
			if err != nil {
				return err
			}
			invalid, err := expressions.BindPredicate(tx.cat, "Task", "Task", []json.RawMessage{
				json.RawMessage(`{"field":"board","op":"has","value":"` + recording + `"}`),
				json.RawMessage(`{"field":"status","op":"ne","value":"completed"}`),
			})
			if err != nil {
				return err
			}
			ref := records.Ref{Object: "Task", ID: task}
			inputs := tx.ruleInputs(nil)
			if err := inputs.load([]records.Ref{ref}); err != nil {
				return err
			}
			block, _, err := inputs.invalidWhen(ref, expressions.FieldRules{
				Field: "predecessors", RelatedObject: "Task", OnEnter: gate, Invalid: invalid,
			})
			if err == nil && block != tc.block {
				t.Errorf("vocals %s, final mix %t: blocked = %t", tc.state, tc.stage == final, block)
			}
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}
