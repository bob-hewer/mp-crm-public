package postgres

import (
	"errors"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/records"
)

func (t *recordTx) boardHasStages(board string) (bool, error) {
	if board == "" || t.defs.Objects["Task"].Fields["stage"].Type != "relation" {
		return false, nil
	}
	var exists bool
	err := t.QueryRow(t.ctx, "SELECT EXISTS(SELECT FROM "+objectTable("TaskStage")+" s WHERE "+activeKeyPredicate("TaskStage", "s")+" s."+attr("boardId")+"=$1)", board).Scan(&exists)
	return exists, err
}

// Resolve the column before the decoder checks write permissions and rules.
// A legacy status change may leave the named column. It must never keep a
// reference to a column of another board or to a different outcome.
func (t *recordTx) taskPlacements(input *records.Graph) (*records.Graph, error) {
	if t.defs.Objects["Task"].Fields["stage"].Type != "relation" {
		return input, nil
	}
	graph := input
	for _, rec := range input.Records() {
		if rec.Ref().Object != "Task" || !rec.IsAssigned("stageId") && !rec.IsAssigned("boardId") && !rec.IsAssigned("status") {
			continue
		}
		values := rec.Assignments()
		stage, explicit := values["stageId"]
		patch := map[string]any{}
		if explicit && stage != nil {
			id, ok := stage.(string)
			if !ok || !records.ValidID(id) {
				return nil, taskInvalid("task_stage")
			}
			if err := t.planningRead("TaskStage", []string{id}, "boardId", "outcome"); err != nil {
				return nil, err
			}
			var state string
			err := t.QueryRow(t.ctx, "SELECT coalesce(s."+attr("outcome")+",'open') FROM "+objectTable("TaskStage")+" s WHERE "+activeKeyPredicate("TaskStage", "s")+" s.id=$1 FOR SHARE OF s", id).Scan(&state)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, taskInvalid("task_stage")
			}
			if err != nil {
				return nil, err
			}
			if status, supplied := values["status"]; supplied && status != state && !rec.IsDraft() {
				return nil, taskInvalid("task_stage")
			}
			patch["status"] = state
		} else if !explicit && !rec.IsDraft() {
			// Internal graph commands need not carry the full original row.
			var clear bool
			board, setBoard := values["boardId"]
			status, setStatus := values["status"]
			if _, ok := board.(string); !ok && board != nil {
				return nil, taskInvalid("task_board")
			}
			if _, ok := status.(string); !ok && status != nil {
				return nil, taskInvalid("task_status")
			}
			sql := "SELECT " + attr("stageId") + " IS NOT NULL AND " +
				"(($2 AND " + attr("boardId") + "::text IS DISTINCT FROM $3) OR " +
				"($4 AND " + attr("status") + " IS DISTINCT FROM $5)) FROM " + objectTable("Task") + " WHERE id=$1"
			err := t.QueryRow(t.ctx, sql, rec.Ref().ID, setBoard, board, setStatus, status).Scan(&clear)
			if err != nil {
				return nil, err
			}
			if clear {
				patch["stageId"] = nil
			}
		}
		if len(patch) == 0 {
			continue
		}
		if graph == input {
			graph = input.Clone()
		}
		target, _ := graph.Lookup(rec.Ref())
		if err := target.Assign(patch); err != nil {
			return nil, err
		}
	}
	return graph, nil
}

// Validate both ends of a move, including edits and deletion of a column.
// Existing unplaced records stay editable when a board first gets columns.
func (t *recordTx) validateTaskStages() error {
	if t.defs.Objects["Task"].Fields["stage"].Type != "relation" {
		return nil
	}
	var moved, touched, columns []string
	for id, c := range t.history {
		switch c.Object {
		case "Task":
			if c.affects("stage", "board", "status") {
				touched = append(touched, id)
			}
			if c.Action == "create" || c.Action == "update" && c.affects("board") {
				moved = append(moved, id)
			}
		case "TaskStage":
			if c.affects("board", "outcome") {
				columns = append(columns, id)
			}
		}
	}
	if len(touched)+len(columns) == 0 {
		return nil
	}
	var invalid bool
	sql := `WITH stages AS NOT MATERIALIZED (
 SELECT s.id,s.` + attr("boardId") + ` board, coalesce(s.` + attr("outcome") + `,'open') state
 FROM ` + objectTable("TaskStage") + ` s WHERE ` + activeKeyPredicate("TaskStage", "s") + ` TRUE)
 SELECT EXISTS (SELECT FROM ` + objectTable("Task") + ` t
 LEFT JOIN stages s ON s.id=t.` + attr("stageId") + `
 WHERE ` + activeKeyPredicate("Task", "t") + `
 ((t.` + attr("stageId") + ` IS NOT NULL AND
    (t.id=ANY($1::text[]::uuid[]) OR t.` + attr("stageId") + `=ANY($2::text[]::uuid[]))
    AND (s.id IS NULL OR t.` + attr("boardId") + ` IS DISTINCT FROM s.board OR t.` + attr("status") + ` IS DISTINCT FROM s.state))
 OR (t.id=ANY($3::text[]::uuid[]) AND t.` + attr("stageId") + ` IS NULL
    AND EXISTS (SELECT FROM stages a WHERE a.board=t.` + attr("boardId") + `))))`
	if err := t.QueryRow(t.ctx, sql, touched, columns, moved).Scan(&invalid); err != nil {
		return err
	}
	if invalid {
		return taskInvalid("task_stage")
	}
	return nil
}
