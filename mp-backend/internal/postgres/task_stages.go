package postgres

import (
	"errors"
	"strings"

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

// On entry into a list's board, prefer its first column with the existing
// outcome. Never replace a chosen column on a same-board edit. Standalone
// boards retain their explicit placement contract.
func (t *recordTx) initialTaskStage(task, board, state string) (string, error) {
	if !t.hasBoardOwners() || !records.ValidID(board) {
		return "", nil
	}
	query := `SELECT s.id::text FROM ` + objectTable("TaskBoard") + ` b
		JOIN ` + objectTable("TaskStage") + ` s ON s.` + attr("boardId") + `=b.id
		LEFT JOIN ` + objectTable("Task") + ` x ON x.id=$1
		WHERE ` + activeKeyPredicate("TaskStage", "s") + activeKeyPredicate("TaskBoard", "b") + ` b.id=$2
		AND (b.` + attr("listId") + ` IS NOT NULL OR b.` + attr("crmObject") + ` IS NOT NULL)
		AND x.` + attr("boardId") + ` IS DISTINCT FROM b.id
		AND coalesce(s.` + attr("outcome") + `,'open')=CASE coalesce(nullif($3,''),x.` + attr("status") + `,'open')
		  WHEN 'completed' THEN 'completed' WHEN 'cancelled' THEN 'cancelled' ELSE 'open' END
		ORDER BY s.` + attr("position") + `,s.id LIMIT 1`
	var id string
	if err := t.QueryRow(t.ctx, query, task, board, state).Scan(&id); errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	} else if err != nil {
		return "", err
	}
	return id, t.planningRead("TaskStage", []string{id}, "position")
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
		if board, ok := values["boardId"].(string); ok && stage == nil && (!explicit || rec.IsDraft()) {
			status, _ := values["status"].(string)
			id, err := t.initialTaskStage(rec.Ref().ID, board, status)
			if err != nil {
				return nil, err
			}
			if id != "" {
				stage, explicit = id, true
				patch["stageId"] = id
			}
		}
		if explicit && stage != nil {
			id, ok := stage.(string)
			if !ok || !records.ValidID(id) {
				return nil, taskInvalid("task_stage")
			}
			if err := t.planningRead("TaskStage", []string{id}, "boardId", "outcome"); err != nil {
				return nil, err
			}
			var state, previous string
			err := t.QueryRow(t.ctx, `SELECT coalesce(s.`+attr("outcome")+`,'open'),coalesce(x.`+attr("status")+`,'')
				FROM `+objectTable("TaskStage")+` s LEFT JOIN `+objectTable("Task")+` x ON x.id=$2
				WHERE `+activeKeyPredicate("TaskStage", "s")+` s.id=$1 FOR SHARE OF s`, id, rec.Ref().ID).Scan(&state, &previous)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, taskInvalid("task_stage")
			}
			if err != nil {
				return nil, err
			}
			// Both unfinished states fit an open column. Entering it must
			// not restart work or take a task out of the board's WIP count.
			status, supplied := values["status"]
			if state == "open" && (status == "in_progress" || !supplied && previous == "in_progress") {
				state = "in_progress"
			}
			if supplied && status != state && !rec.IsDraft() {
				return nil, taskInvalid("task_stage")
			}
			if rec.IsDraft() || state != previous {
				patch["status"] = state
			}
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
	sql, args := taskStageValidationSQL(touched, columns, moved)
	var invalid bool
	if err := t.QueryRow(t.ctx, sql, args...).Scan(&invalid); err != nil {
		return err
	}
	if invalid {
		return taskInvalid("task_stage")
	}
	return nil
}

func taskStageValidationSQL(touched, columns, moved []string) (string, []any) {
	// An empty stage-ID array is still an unknown parameter in a generic
	// plan. Including it in an OR can scan every task on a populated board
	// for a single status edit. Restrict the input before testing outcomes.
	var scope []string
	var args []any
	if len(touched) > 0 {
		scope = append(scope, "t.id=ANY("+addArg(&args, touched)+"::text[]::uuid[])")
	}
	if len(columns) > 0 {
		scope = append(scope, "t."+attr("stageId")+"=ANY("+addArg(&args, columns)+"::text[]::uuid[])")
	}
	invalid := `(t.` + attr("stageId") + ` IS NOT NULL AND
    (s.id IS NULL OR t.` + attr("boardId") + ` IS DISTINCT FROM s.board OR
    CASE WHEN t.` + attr("status") + `='in_progress' THEN 'open' ELSE t.` + attr("status") + ` END IS DISTINCT FROM s.state))`
	// Board moves and creations are always a subset of touched tasks.
	if len(moved) > 0 {
		invalid += ` OR (t.id=ANY(` + addArg(&args, moved) + `::text[]::uuid[]) AND t.` + attr("stageId") + ` IS NULL
    AND EXISTS (SELECT FROM stages a WHERE a.board=t.` + attr("boardId") + `))`
	}
	sql := `WITH stages AS NOT MATERIALIZED (
 SELECT s.id,s.` + attr("boardId") + ` board, coalesce(s.` + attr("outcome") + `,'open') state
 FROM ` + objectTable("TaskStage") + ` s WHERE ` + activeKeyPredicate("TaskStage", "s") + ` TRUE)
 SELECT EXISTS (SELECT FROM ` + objectTable("Task") + ` t
 LEFT JOIN stages s ON s.id=t.` + attr("stageId") + `
 WHERE ` + activeKeyPredicate("Task", "t") + ` (` + strings.Join(scope, " OR ") + `) AND (` + invalid + `))`
	return sql, args
}

// An exact unlink of a saved singular relation is a clear only when the
// requested target is still linked. Resolve it under the version fence so
// placement, column hooks and the relation writer all see the same change.
func (g *recordGraph) resolveTaskUnlinks(input *records.Graph) (*records.Graph, error) {
	edits := input.MembershipEdits()
	if len(edits) > maxGraphReferences {
		return nil, records.ErrInvalid
	}
	targets := map[records.Ref]bool{}
	changes := map[endpoint]bool{}
	for _, e := range edits {
		if e.Add || e.Anchor.Object != "Task" || e.Field != "stage" && e.Field != "board" {
			continue
		}
		ep := endpoint{e.Anchor, e.Field}
		current, err := g.baseline(ep)
		if err != nil {
			return nil, err
		}
		targets[e.Target] = true
		if len(current) == 1 && current[0] == e.Target {
			changes[ep] = true
		}
	}
	if len(changes) == 0 {
		return input, nil
	}
	// SetLinks replaces all deltas at that endpoint, including stale targets.
	// Check their visibility before discarding them.
	if err := g.checkTargets(targets); err != nil {
		return nil, err
	}
	graph := input.Clone()
	for ep := range changes {
		if err := graph.SetLinks(ep.anchor, ep.field); err != nil {
			return nil, err
		}
	}
	return graph, nil
}
