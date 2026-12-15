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

func (stages taskBoardStages) status(values map[string]any, column string) string {
	if values == nil {
		return ""
	}
	if values["boardId"] == nil && values["stageId"] == nil && column == "u" {
		if values["status"] != nil {
			return stringValue(values, "status")
		}
		return backlogStatus(values)
	}
	board, stage := stringValue(values, "boardId"), stringValue(values, "stageId")
	// Match the original stage before merging equal roles into a status.
	// Otherwise a stale rank from another stage would become active again.
	if board == "" || stage == "" || column != "v:"+stage {
		return ""
	}
	return stages[board][stage]
}

func (b *presentationBuilder) boardPosition(owner string, values, rows map[string]any, rank int64, stages taskBoardStages) (BoardPosition, bool) {
	key, ok := strings.CutPrefix(stringValue(values, "status_field_id"), owner+".")
	object := DestinationObject(owner)
	field := viewFieldKey(object, key)
	id, column := stringValue(values, "record_id"), stringValue(values, "column_key")
	row, exists := rows[id]
	if !ok || !exists || !records.ValidID(id) || owner == "" || key == "" {
		return BoardPosition{}, false
	}
	choices, valid := b.boardOptions(object, field)
	if !valid {
		return BoardPosition{}, false
	}
	source := property(row, "values")
	value := source[key]
	if owner == "Task" && key == "stageId" {
		status := stages.status(source, column)
		if !slices.Contains(choices, status) {
			return BoardPosition{}, false
		}
		// Different boards or stages may share a status. Preserve each
		// stage's ranks and leave ties to the ordinary board ID ordering.
		return BoardPosition{object, field, "v:" + status, id, rank}, true
	}
	if value == nil {
		if column != "u" {
			return BoardPosition{}, false
		}
	} else {
		status, ok := value.(string)
		if checked, boolean := value.(bool); boolean {
			kind, _, known := b.cat.RecordField(object, field)
			status, ok = strconv.FormatBool(checked), known && kind.Type == "boolean"
		}
		if !ok || !slices.Contains(choices, status) || column != "v:"+status {
			return BoardPosition{}, false
		}
	}
	return BoardPosition{object, field, column, id, rank}, true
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
