package postgres

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

func TestInsertTaskStageBetweenDenseColumns(t *testing.T) {
	ctx := t.Context()
	r, _, actor := recordFixture(t, nil)
	type values = map[string]any
	board := fCreate(t, r, actor, "TaskBoard", values{"name": "Delivery"})
	first := fCreate(t, r, actor, "TaskStage", values{"name": "New", "boardId": board.ID, "position": 0})
	last := fCreate(t, r, actor, "TaskStage", values{"name": "Done", "boardId": board.ID, "position": 1, "outcome": "completed"})
	insert := records.Change{
		Values: values{"name": "Rejected", "position": 10, "boardId": board.ID, "outcome": "cancelled", "color": "rose"},
		Related: []records.Node{
			{Object: "TaskBoard", ID: board.ID, Version: board.Version, Values: values{}},
			{Object: "TaskStage", ID: last.ID, Version: last.Version, Values: values{"position": 20}},
		},
	}
	added, err := r.Create(ctx, actor, "TaskStage", insert)
	if err != nil || added.Values["color"] != "rose" || added.Values["outcome"] != "cancelled" {
		t.Fatal("column settings", added, err)
	}
	if _, err := r.Create(ctx, actor, "TaskStage", insert); !errors.Is(err, records.ErrConflict) {
		t.Fatal("accepted stale neighbor", err)
	}
	if _, err := r.Update(ctx, actor, "TaskStage", added.ID, records.Change{Version: added.Version, Values: values{"color": "invalid"}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("accepted an unknown palette color", err)
	}
	page, err := r.Query(ctx, actor, "TaskStage", records.Query{Limit: 10, Sort: []records.QuerySort{{Field: "position"}}})
	if err != nil || len(page.Items) != 3 || page.Items[0].ID != first.ID || page.Items[1].ID != added.ID ||
		page.Items[1].Values["color"] != "rose" || page.Items[2].ID != last.ID {
		t.Fatal("incorrect column order or partial insertion", page, err)
	}
}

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
	last, err := f.Get(ctx, f.admin, "TaskStage", last.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Update(ctx, f.admin, "TaskStage", last.ID, records.Change{Version: last.Version, Values: map[string]any{"outcome": "open"}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("changed the outcome of an occupied stage", err)
	}
	row, err := update(map[string]any{"boardId": other.ID})
	if err != nil || row.Values["stageId"] != nil {
		t.Fatal(row, err)
	}
}

// PostgreSQL may cache a generic plan once the same status edit has run
// several times. It must still be a lookup even if every task is in one stage.
func TestTaskStageStatusLookup(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, nil)
	board := fCreate(t, r, p, "TaskBoard", map[string]any{"name": "Recording"})
	stage := fCreate(t, r, p, "TaskStage", map[string]any{"name": "New", "boardId": board.ID})
	task := fCreate(t, r, p, "Task", map[string]any{"name": "Track", "boardId": board.ID, "stageId": stage.ID})
	fields := []string{"id", attr("name"), attr("createdAt"), attr("updatedAt"), attr("createdById"), attr("updatedById"), attr("boardId"), attr("stageId"), attr("status")}
	stmt := `WITH data AS MATERIALIZED (SELECT gen_random_uuid() id FROM generate_series(1,5000)),
 ids AS (INSERT INTO ` + accountIdentities + `(id,object_key) SELECT id,'Task' FROM data RETURNING id),
 versions AS (INSERT INTO ` + lifecycle + `(id,version) SELECT id,1 FROM ids)
 INSERT INTO ` + objectTable("Task") + "(" + strings.Join(fields, ",") + `)
 SELECT id,'Track',now(),now(),$1,$1,$2,$3,'open' FROM data`
	if _, err := pool.Exec(ctx, stmt, p.SubjectID, board.ID, stage.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "ANALYZE "+objectTable("Task")); err != nil {
		t.Fatal(err)
	}
	query, _ := taskStageValidationSQL([]string{task.ID}, nil, nil)
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	// GENERIC_PLAN takes the query with unbound placeholders.
	result, err := conn.Conn().PgConn().Exec(ctx, "EXPLAIN (GENERIC_PLAN, FORMAT JSON, COSTS OFF) "+query).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	plan := string(result[0].Rows[0][0])
	if !strings.Contains(plan, `"Index Cond": "(id = ANY`) {
		t.Fatal("status validation did not look up the edited task by ID", plan)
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
