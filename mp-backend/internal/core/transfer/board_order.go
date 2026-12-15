package transfer

import (
	"cmp"
	"maps"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"mpcrm/internal/core/fieldtypes"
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

func sourceBoardColumn(value any, choices []string, boolean, taskStage bool) (string, bool) {
	if value == nil {
		return "u", true
	}
	status, ok := value.(string)
	if checked, flag := value.(bool); flag && boolean {
		status, ok = strconv.FormatBool(checked), true
	}
	if !ok || !taskStage && !slices.Contains(choices, status) {
		return "", false
	}
	return "v:" + status, true
}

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
	value, present := source[key]
	taskStage := owner == "Task" && key == "stageId"
	taskOutcome := owner == "Task" && key == "taskOutcome"
	kind, _, _ := b.cat.RecordField(object, field)
	if column != "u" {
		saved, prefixed := strings.CutPrefix(column, "v:")
		switch {
		case taskStage:
			valid = records.ValidID(saved)
		case taskOutcome:
			valid = TaskOutcomeStatus(saved) != ""
		case kind.Type == "boolean":
			valid = slices.Contains(choices, saved)
		default:
			// A former enum option may have been removed from the catalogue.
			valid = fieldtypes.ValidOption(saved)
		}
		if !prefixed || !valid {
			return BoardPosition{}, "unknownOption"
		}
	}
	current, ok := sourceBoardColumn(value, choices, kind.Type == "boolean", taskStage || taskOutcome)
	if taskOutcome && value != nil && TaskOutcomeStatus(stringValue(source, key)) == "" {
		return BoardPosition{}, "unknownOption"
	}
	if !ok {
		return BoardPosition{}, "unknownOption"
	}
	target := current
	if taskStage || taskOutcome {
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

// V1 sorted manual lanes by rank NULLS LAST, identity.created_at and ID.
// The native board breaks ties by ID, so materialize that order once during
// import. Only a position which joined its current source column can lead.
func (b *presentationBuilder) completeBoardOrder(object, field string, rows map[string]any, positions map[[3]string]int) {
	choices, valid := b.boardOptions(object, field)
	if !valid || len(rows) == 0 {
		return
	}
	kind, _, _ := b.cat.RecordField(object, field)
	type card struct {
		id      string
		created time.Time
		rank    int64
	}
	columns := map[string][]card{}
	for id, row := range rows {
		identity := property(row, "identity")
		value, present := property(row, "values")[field]
		if !present || identity["deleted_at"] != nil || !records.ValidID(id) {
			continue
		}
		column, ok := sourceBoardColumn(value, choices, kind.Type == "boolean", false)
		if !ok {
			continue
		}
		created, err := time.Parse(time.RFC3339Nano, stringValue(identity, "created_at"))
		index, ranked := positions[[3]string{object, field, id}]
		if err != nil && !ranked {
			// Partial exports without timestamps supply no order to preserve.
			continue
		}
		item := card{id: id, created: created}
		if ranked {
			item.rank = b.BoardPositions[index].Rank
		}
		columns[column] = append(columns[column], item)
	}
	for _, column := range slices.Sorted(maps.Keys(columns)) {
		cards := columns[column]
		slices.SortFunc(cards, func(a, b card) int {
			if (a.rank == 0) != (b.rank == 0) {
				return cmp.Compare(b.rank, a.rank)
			}
			return cmp.Or(cmp.Compare(a.rank, b.rank), a.created.Compare(b.created), strings.Compare(a.id, b.id))
		})
		var previous int64
		for i, item := range cards {
			// Keep existing ranks where possible and reserve one integer
			// for each remaining card, even near the bigint upper bound.
			rank := min(max(item.rank, previous+1), math.MaxInt64-int64(len(cards)-i-1))
			previous = rank
			if item.rank != 0 {
				index := positions[[3]string{object, field, item.id}]
				b.BoardPositions[index].Rank = rank
			} else {
				b.BoardPositions = append(b.BoardPositions, BoardPosition{object, field, column, item.id, rank})
			}
		}
	}
}
