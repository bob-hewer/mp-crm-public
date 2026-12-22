package postgres

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestKanbanDisabledTarget(t *testing.T) {
	ctx := t.Context()
	spec := strings.Replace(orderColumns, `"key":"waiting"`, `"key":"waiting","disabledTargets":["paid"]`, 1)
	base, pool, actor := recordFixture(t, pipelineFiles(spec))
	db := &Service{sessionPool: pool}
	db.ConfigureKanban(records.KanbanCapabilities{Transitions: true})
	r := db.Records(base.snapshot)
	card := fCreate(t, r, actor, "Deal", map[string]any{"name": "Order", "status": "waiting"})
	anchor := fCreate(t, r, actor, "Deal", map[string]any{"name": "Paid", "status": "paid"})
	move := presentation.BoardMove{Target: presentation.Target{Object: "Deal", ID: card.ID, Version: 1}, GroupBy: "status", Value: "paid", Position: &presentation.BoardPosition{Before: anchor.ID, BoardVersion: 1}}
	changes := map[string]any{"status": "paid"}
	proposal := records.Node{Object: "Deal", ID: card.ID, Version: 1, Values: changes}
	rejected := func(err error) {
		t.Helper()
		if issues := records.ValidationIssues(err); !errors.Is(err, records.ErrInvalid) || len(issues) != 1 || issues[0].Code != "kanban_transition" {
			t.Fatal("disabled direction", err, issues)
		}
	}
	_, err := r.ValidateEdits(ctx, actor, proposal, nil, nil)
	rejected(err)
	_, err = r.MoveBoard(ctx, actor, move)
	rejected(err)
	_, err = r.Update(ctx, actor, "Deal", card.ID, records.Change{Version: 1, Values: changes})
	rejected(err)
	if row, err := r.Get(ctx, actor, "Deal", card.ID); err != nil || row.Version != 1 || row.Values["status"] != "waiting" {
		t.Fatal("changed after refusal", row, err)
	}
	if _, err := base.MoveBoard(ctx, actor, move); err != nil {
		t.Fatal("disabled feature must leave position and move available", err)
	}
	back := records.Change{Version: 2, Values: map[string]any{"status": "waiting"}}
	if _, err := r.Update(ctx, actor, "Deal", card.ID, back); err != nil {
		t.Fatal("reverse move", err)
	}
	_, err = r.Update(ctx, actor, "Deal", card.ID, records.Change{Version: 3, Values: changes})
	rejected(err)
}

func TestKanbanTaskDisabledTarget(t *testing.T) {
	ctx := t.Context()
	base, pool, actor := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	db.ConfigureKanban(records.KanbanCapabilities{Transitions: true})
	r := db.Records(base.snapshot)
	type values = map[string]any
	board := fCreate(t, r, actor, "TaskBoard", values{"name": "Delivery"})
	src := fCreate(t, r, actor, "TaskStage", values{"name": "Draft", "boardId": board.ID, "position": 1})
	dst := fCreate(t, r, actor, "TaskStage", values{"name": "Done", "boardId": board.ID, "outcome": "completed"})
	card := fCreate(t, r, actor, "Task", values{"name": "Order", "boardId": board.ID, "stageId": src.ID})
	move := tasks.Edit{ID: card.ID, Version: 1, Values: values{"stageId": dst.ID}}
	if _, err := r.TaskPlan(ctx, actor, []tasks.Edit{move}, true); err != nil {
		t.Fatal(err)
	}
	other := fCreate(t, r, actor, "TaskBoard", values{"name": "Unrelated"})
	foreign := fCreate(t, r, actor, "TaskStage", values{"name": "Wrong destination", "boardId": other.ID})
	for _, targets := range [][]string{{src.ID}, {foreign.ID}, {dst.ID, dst.ID}, {"unknown"}} {
		disabled, err := json.Marshal(targets)
		if err != nil {
			t.Fatal(err)
		}
		patch := records.Change{Version: 1, Values: values{}, ColumnRules: &records.ColumnRules{DisabledTargets: disabled}}
		if _, err := r.Update(ctx, actor, "TaskStage", src.ID, patch); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("invalid destinations", targets, err)
		}
	}
	limit := records.Change{Version: 1, Values: values{}, ColumnRules: &records.ColumnRules{DisabledTargets: json.RawMessage(`["` + dst.ID + `"]`)}}
	if _, err := r.Update(ctx, actor, "TaskStage", src.ID, limit); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Update(ctx, actor, "TaskStage", src.ID, limit); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("accepted stale column version", err)
	}
	if hidden, err := base.Get(ctx, actor, "TaskStage", src.ID); err != nil || hidden.ColumnRules == nil || hidden.ColumnRules.DisabledTargets != nil {
		t.Fatal("disabled switch exposed targets", hidden, err)
	}
	if _, err := base.Update(ctx, actor, "TaskStage", src.ID, records.Change{Version: 2, Values: values{"name": "Queue"}}); err != nil {
		t.Fatal(err)
	}
	active, err := r.Get(ctx, actor, "TaskStage", src.ID)
	if err != nil || active.ColumnRules == nil || !strings.Contains(string(active.ColumnRules.DisabledTargets), dst.ID) {
		t.Fatal("lost saved direction", active, err)
	}
	for _, preview := range []bool{false, true} {
		if _, err := r.TaskPlan(ctx, actor, []tasks.Edit{move}, preview); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("ignored disabled direction", preview, err)
		}
	}
	if _, err := r.Update(ctx, actor, "Task", card.ID, records.Change{Version: 1, Values: move.Values}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("direct stage change", err)
	}
	if _, err := base.Update(ctx, actor, "Task", card.ID, records.Change{Version: 1, Values: move.Values}); err != nil {
		t.Fatal("disabled switch must suspend routes", err)
	}
	if _, err := r.Update(ctx, actor, "Task", card.ID, records.Change{Version: 2, Values: values{"stageId": src.ID}}); err != nil {
		t.Fatal("allowed return", err)
	}
	clear := records.Change{Version: 3, Values: values{}, ColumnRules: &records.ColumnRules{DisabledTargets: json.RawMessage(`[]`)}}
	if _, err := r.Update(ctx, actor, "TaskStage", src.ID, clear); err != nil {
		t.Fatal("restore direction", err)
	}
	if _, err := r.Update(ctx, actor, "Task", card.ID, records.Change{Version: 3, Values: move.Values}); err != nil {
		t.Fatal("restored direction", err)
	}
}

func TestKanbanTaskStatusRoute(t *testing.T) {
	ctx := t.Context()
	base, pool, actor := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	db.ConfigureKanban(records.KanbanCapabilities{Transitions: true})
	r := db.Records(base.snapshot)
	type values = map[string]any
	board := fCreate(t, r, actor, "TaskBoard", values{"name": "Delivery"})
	done := fCreate(t, r, actor, "TaskStage", values{"name": "Done", "boardId": board.ID, "outcome": "completed", "position": 1})
	other := fCreate(t, r, actor, "TaskStage", values{"name": "Paid", "boardId": board.ID, "outcome": "completed", "position": 2})
	start, err := r.Create(ctx, actor, "TaskStage", records.Change{Values: values{"name": "Queue", "boardId": board.ID},
		ColumnRules: &records.ColumnRules{DisabledTargets: json.RawMessage(`["` + done.ID + `"]`)}})
	if err != nil {
		t.Fatal(err)
	}
	card := fCreate(t, r, actor, "Task", values{"name": "Order", "boardId": board.ID, "stageId": start.ID})
	finish := records.Node{Object: "Task", ID: card.ID, Version: 1, Values: values{"status": "completed"}}
	if _, err := r.ValidateEdits(ctx, actor, finish, nil, nil); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("card preview bypassed the route", err)
	}
	if _, err := r.Update(ctx, actor, "Task", card.ID, records.Change{Version: 1, Values: finish.Values}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("status bypassed the route", err)
	}
	if _, err := r.Update(ctx, actor, "Task", card.ID, records.Change{Version: 1, Values: values{"stageId": other.ID}}); err != nil {
		t.Fatal("the same outcome on another allowed stage", err)
	}
	reopened, err := r.Update(ctx, actor, "Task", card.ID, records.Change{Version: 2, Values: values{"status": "open"}})
	if err != nil || reopened.Values["stageId"] != nil {
		t.Fatal("fallback must preserve the empty stage reference", reopened, err)
	}
	if _, err := r.Update(ctx, actor, "Task", card.ID, records.Change{Version: 3, Values: values{"stageId": done.ID}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("implicit source bypassed the rule", err)
	}
	if _, err := r.Update(ctx, actor, "Task", card.ID, records.Change{Version: 3, Values: values{"boardId": nil}}); err != nil {
		t.Fatal("backlog is outside named columns", err)
	}
	if _, err := r.Update(ctx, actor, "Task", card.ID, records.Change{Version: 4, Values: finish.Values}); err != nil {
		t.Fatal("unassigned task inherited an unrelated board's direction", err)
	}
}
