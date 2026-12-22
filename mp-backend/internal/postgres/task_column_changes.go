package postgres

import (
	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/records"
)

// A nil pointer retains the old relation. A pointer to "" explicitly clears it.
type taskColumnEdit struct {
	ref          records.Ref
	create       bool
	board, stage *string
	status       string
}

func (g *recordGraph) taskColumnEdits() []taskColumnEdit {
	byID := map[string]taskColumnEdit{}
	for ep, value := range g.single {
		if ep.anchor.Object != "Task" || (ep.field != "stage" && ep.field != "board") {
			continue
		}
		edit := byID[ep.anchor.ID]
		edit.ref, edit.create = ep.anchor, g.isNew(ep.anchor)
		if ep.field == "stage" {
			edit.stage = &value.ID
		} else {
			edit.board = &value.ID
		}
		byID[ep.anchor.ID] = edit
	}
	for id, node := range g.nodes {
		if node.ref.Object != "Task" {
			continue
		}
		if status, ok := node.data.Columns["status"].(string); ok {
			edit := byID[id]
			edit.ref, edit.create, edit.status = node.ref, node.create, status
			byID[id] = edit
		}
	}
	var result []taskColumnEdit
	for _, id := range sortedKeys(byID) {
		edit := byID[id]
		if !edit.create || edit.stage != nil || edit.board != nil {
			result = append(result, edit)
		}
	}
	return result
}

func taskColumnSQL(stage, board, status string) string {
	return "coalesce(" + stage + ",(SELECT s.id FROM " + objectTable("TaskStage") + " s WHERE " + activeKeyPredicate("TaskStage", "s") +
		"s." + attr("boardId") + "=" + board + " AND coalesce(s." + attr("outcome") + ",'open')=CASE " + status +
		" WHEN 'completed' THEN 'completed' WHEN 'cancelled' THEN 'cancelled' ELSE 'open' END ORDER BY s." + attr("position") + ",s.id LIMIT 1))::text"
}

// Legacy status edits can clear the explicit stage. Follow the board's first
// matching outcome on either side, independently of the caller's view order
// and visibility. Do not write the inferred ID back into the task.
func (t *recordTx) taskColumnChanges(edits []taskColumnEdit) ([]columnChange, error) {
	if len(edits) == 0 || t.defs.Objects["Task"].Fields["stage"].Type != "relation" {
		return nil, nil
	}
	var ids, statuses []string
	var boards, stages []*string
	var creates []bool
	for _, edit := range edits {
		ids, statuses = append(ids, edit.ref.ID), append(statuses, edit.status)
		boards, stages = append(boards, edit.board), append(stages, edit.stage)
		creates = append(creates, edit.create)
	}
	// Read all baselines in the same snapshot. An unassigned task has no
	// board and cannot inherit a named column from another board in the list.
	query := `WITH placement AS (
		SELECT e.id, t.` + attr("boardId") + ` AS board,t.` + attr("stageId") + ` AS stage,t.` + attr("status") + ` AS status,
			CASE WHEN e.board IS NULL THEN t.` + attr("boardId") + ` ELSE nullif(e.board,'')::uuid END AS next_board,
			CASE WHEN e.stage IS NULL THEN t.` + attr("stageId") + ` ELSE nullif(e.stage,'')::uuid END AS next_stage,
			coalesce(nullif(e.status,''),t.` + attr("status") + `) AS next_status
		FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::boolean[]) e(id,board,stage,status,creating)
		LEFT JOIN ` + objectTable("Task") + ` t ON NOT e.creating AND t.id=e.id::uuid)
	SELECT id,coalesce(` + taskColumnSQL("stage", "board", "status") + `,''),coalesce(` + taskColumnSQL("next_stage", "next_board", "next_status") + `,'')
	FROM placement ORDER BY id`
	rows, err := t.Query(t.ctx, query, ids, boards, stages, statuses, creates)
	if err != nil {
		return nil, err
	}
	var changes []columnChange
	var id, from, to string
	_, err = pgx.ForEachRow(rows, []any{&id, &from, &to}, func() error {
		if from != to {
			changes = append(changes, columnChange{endpoint: endpoint{records.Ref{Object: "Task", ID: id}, "stage"}, from: from, to: to})
		}
		return nil
	})
	return changes, err
}
