package transfer

import (
	"slices"
	"strconv"
	"strings"

	"mpcrm/internal/core/records"
)

// Board positions belong to the record store. Workspace preferences are
// readable by people who may not be allowed to see any of these UUIDs.
type BoardPosition struct {
	Object, Field, Column, Record string
	Rank                          int64
}

type taskBoardStages map[string]map[string]string

func sourceTaskStages(settings map[string]any) taskBoardStages {
	stages := taskBoardStages{}
	for key, row := range settings {
		if table, _, _ := strings.Cut(key, "/"); table != "mp_task_board" {
			continue
		}
		board, statuses, ok := readTaskBoard(row)
		if _, duplicate := stages[board.ID]; !ok || duplicate {
			// The task adapter will reject the malformed catalogue on restore.
			// Never choose a definition based on map iteration order here.
			statuses = nil
		}
		stages[board.ID] = statuses
	}
	return stages
}

func (stages taskBoardStages) status(values map[string]any) string {
	if values["boardId"] == nil && values["stageId"] == nil {
		if values["status"] != nil {
			return stringValue(values, "status")
		}
		return backlogStatus(values)
	}
	return stages[stringValue(values, "boardId")][stringValue(values, "stageId")]
}

const inactiveBoardPosition = "columnMismatch"

func (b *presentationBuilder) boardPosition(owner, key string, values, rows map[string]any, rank int64, stages taskBoardStages) (BoardPosition, string) {
	if owner == "" || key == "" {
		return BoardPosition{}, "unsupportedField"
	}
	object := DestinationObject(owner)
	field := viewFieldKey(object, key)
	id, column := stringValue(values, "record_id"), stringValue(values, "column_key")
	source := property(rows[id], "values")
	if !records.ValidID(id) || source == nil {
		return BoardPosition{}, "missingRecord"
	}
	choices, valid := b.boardOptions(object, field)
	if !valid {
		return BoardPosition{}, "unsupportedField"
	}
	if column != "u" && (!strings.HasPrefix(column, "v:") || len(column) == 2) {
		return BoardPosition{}, "unknownOption"
	}
	value, present := source[key]
	current := "u"
	taskStage := owner == "Task" && key == "stageId"
	if value != nil {
		status, ok := value.(string)
		if checked, boolean := value.(bool); boolean {
			kind, _, known := b.cat.RecordField(object, field)
			status, ok = strconv.FormatBool(checked), known && kind.Type == "boolean"
		}
		if !ok || !taskStage && !slices.Contains(choices, status) {
			return BoardPosition{}, "unknownOption"
		}
		current = "v:" + status
	}
	target := current
	if taskStage {
		status := stages.status(source)
		if !slices.Contains(choices, status) {
			return BoardPosition{}, "unknownOption"
		}
		// Merged stages keep their ranks and use ordinary ID ordering for ties.
		target = "v:" + status
	}
	// V1 joined ranks by the exact source column, including "u" for SQL NULL.
	// A status change outside the board could leave a dormant row. Compare
	// before merging stages and never infer a mismatch from a missing field.
	if !present && !(taskStage && column == "u") {
		return BoardPosition{}, "unknownOption"
	}
	if column != current {
		return BoardPosition{}, inactiveBoardPosition
	}
	return BoardPosition{object, field, target, id, rank}, ""
}

// V1 ordered a board by manual rank. A configured record sort is the
// automatic fallback only where there is no position to preserve.
func (b *presentationBuilder) boardMode(d *display, object string) {
	tabs := d.tabs[object]
	field, _ := tabs["board"]["groupBy"].(string)
	hasSort := tabs["table"]["sort"] != nil
	if d.base != nil {
		if field == "" {
			field, _ = d.base.tabs[object]["board"]["groupBy"].(string)
		}
		if !hasSort {
			return
		}
	}
	if field == "" {
		return
	}
	mode := "manual"
	if hasSort && !b.rankedBoards[[2]string{object, field}] {
		mode = "automatic"
	}
	d.tab(object, "board")["boardOrder"] = mode
}
