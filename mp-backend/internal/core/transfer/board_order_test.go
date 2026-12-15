package transfer

import (
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

func TestLegacyTaskBoardPositions(t *testing.T) {
	catalog := entityCatalog(t, fstest.MapFS{})
	type obj = map[string]any
	stage, other := records.NewID(), records.NewID()
	left, right, list := records.NewID(), records.NewID(), records.NewID()
	board := func(id, role string) obj {
		return obj{"id": id, "list_id": list, "definition": obj{
			"id": id, "name": "Board", "stages": []obj{{"id": stage, "role": role}, {"id": other, "role": "normal"}},
		}}
	}
	task := func(board, stage string) obj { return obj{"boardId": board, "stageId": stage} }
	for _, tc := range []struct {
		name, column, status string
		values               obj
	}{
		{"own board", "v:" + stage, "in_progress", task(left, stage)},
		{"same stage UUID on another board", "v:" + stage, "completed", task(right, stage)},
		{"different stage with same role", "v:" + other, "in_progress", task(left, other)},
		{"backlog", "u", "open", obj{"boardId": nil, "stageId": nil, "completed": false}},
		{"completed backlog", "u", "completed", obj{"completed": true}},
		{"stale source even if both roles match", "v:" + stage, "", task(left, other)},
		{"unknown stage on this board", "v:" + left, "", task(right, left)},
		{"missing board", "v:" + stage, "", task(records.NewID(), stage)},
		{"stage without board", "v:" + stage, "", obj{"stageId": stage}},
		{"board without stage", "u", "", obj{"boardId": left}},
		{"stale backlog", "u", "", task(left, stage)},
		{"old stage for backlog", "v:" + stage, "", obj{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			id := records.NewID()
			sections := map[string][]byte{
				"settings": entityJSON(obj{
					"mp_task_board/1": board(left, "normal"),
					"mp_task_board/2": board(right, "success"),
					"mp_kanban_position/1": obj{"object_id": "Task", "status_field_id": "Task.stageId", "record_id": id,
						"column_key": tc.column, "rank_value": 125},
				}),
				"records:Task":        entityJSON(obj{id: obj{"values": tc.values}}),
				"instancePreferences": []byte(`{"records":{"Task":{"sort":{"field":"name","direction":"desc"}}}}`),
			}
			result, err := ConvertPresentation(catalog, sections)
			if err != nil {
				t.Fatal(err)
			}
			if tc.status == "" {
				if len(result.BoardPositions) != 0 || !slices.Equal(result.Warnings, []string{"legacy_board_position"}) || len(result.WarningDetails) != 1 {
					t.Fatal(result)
				}
				if !slices.Equal(result.WarningDetails[0].Examples, []WarningLocation{{Object: "Task", Field: "stageId", Section: "kanban"}}) {
					t.Fatal(result.WarningDetails)
				}
				return
			}
			want := BoardPosition{"Task", "status", "v:" + tc.status, id, 125}
			if len(result.Warnings) != 0 || !slices.Equal(result.BoardPositions, []BoardPosition{want}) || len(result.Preferences) != 1 {
				t.Fatal(result)
			}
			doc := string(result.Preferences[0].Values["recordViews.Task"])
			if !strings.Contains(doc, `"boardOrder":"manual"`) || !strings.Contains(doc, `"groupBy":"status"`) || strings.Contains(doc, id) {
				t.Fatal(doc)
			}
		})
	}
}

func TestLegacyTaskBoardPositionsAmbiguousSource(t *testing.T) {
	type obj = map[string]any
	catalog := entityCatalog(t, fstest.MapFS{})
	id, board, list, stage := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	definition := func(role string) obj {
		return obj{"id": board, "list_id": list, "definition": obj{
			"id": board, "name": "Duplicate", "stages": []obj{{"id": stage, "role": role}},
		}}
	}
	sections := map[string][]byte{
		"settings": entityJSON(obj{
			"mp_task_board/1":   definition("normal"),
			"mp_task_board/2":   definition("success"),
			"mp_kanban_board/1": obj{"object_id": "Task", "status_field_id": "Task.dueAt"},
			"mp_kanban_position/1": obj{"object_id": "Task", "status_field_id": "Task.stageId", "record_id": id,
				"column_key": "v:" + stage, "rank_value": 125},
		}),
		"records:Task": entityJSON(obj{id: obj{"values": obj{"boardId": board, "stageId": stage}}}),
	}
	result, err := ConvertPresentation(catalog, sections)
	if err != nil || len(result.BoardPositions) != 0 || len(result.WarningDetails) != 2 ||
		!slices.Equal(result.Warnings, []string{"legacy_board_group", "legacy_board_position"}) {
		t.Fatal(err, result)
	}
	for i, field := range []string{"dueAt", "stageId"} {
		if !slices.Equal(result.WarningDetails[i].Examples, []WarningLocation{{Object: "Task", Field: field, Section: "kanban"}}) {
			t.Fatal(result.WarningDetails)
		}
	}
	if err := PrepareTaskSettings(&RestorePlan{Sections: sections}); err == nil {
		t.Fatal("duplicate task board accepted")
	}
}
