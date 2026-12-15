package transfer

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

func TestLegacyOrderBoardPositions(t *testing.T) {
	type obj = map[string]any
	files := fstest.MapFS{}
	sections := map[string][]byte{
		"entity:Order": []byte(`{"formatVersion":2,"key":"Order","titleField":"name","fields":{
			"name":{"type":"short_text"},"status":{"type":"enum","config":{"options":["new",{"key":"old","label":"Archived","active":false}]}}
		}}`),
		"instancePreferences": []byte(`{"records":{"Order":{"sort":{"field":"name","direction":"desc"}}}}`),
	}
	catalog := publishEntities(t, entityCatalog(t, files), files, sections)
	rows, settings := obj{}, obj{"mp_kanban_board/1": obj{"object_id": "Order", "status_field_id": "Order.status", "revision": 2}}
	add := func(value any, column string) BoardPosition {
		id, index := records.NewID(), len(settings)+1
		rows[id] = obj{"identity": obj{"id": id}, "values": obj{"record_id": id, "status": value}}
		settings[fmt.Sprintf("mp_kanban_position/%02d", index)] = obj{"object_id": "Order", "status_field_id": "Order.status",
			"record_id": id, "column_key": column, "rank_value": index * 100}
		return BoardPosition{"Order", "status", column, id, int64(index * 100)}
	}
	// All four rows fail the v1 column join. Neither an archived option
	// nor SQL NULL is a reason to drop a position if its own column matches.
	add("new", "v:old")
	add("old", "v:new")
	add(nil, "v:new")
	add("new", "u")
	check := func(mode string, want ...BoardPosition) {
		t.Helper()
		sections["records:Order"], sections["settings"] = entityJSON(rows), entityJSON(settings)
		result, err := ConvertPresentation(catalog, sections)
		if err != nil || !slices.Equal(result.BoardPositions, want) || len(result.WarningDetails) != 1 || len(result.Preferences) != 1 {
			t.Fatal(err, result)
		}
		w := result.WarningDetails[0]
		if w.Code != "legacy_board_inactive" || w.Count != 4 ||
			!slices.Equal(w.Examples, []WarningLocation{{Object: "Order", Field: "status", Section: "kanban", Setting: "columnMismatch"}}) {
			t.Fatal(w)
		}
		if doc := string(result.Preferences[0].Values["recordViews.Order"]); !strings.Contains(doc, `"boardOrder":"`+mode+`"`) {
			t.Fatal(doc)
		}
	}
	check("automatic")
	delete(sections, "instancePreferences")
	check("manual")
	sections["instancePreferences"] = []byte(`{"records":{"Order":{"sort":{"field":"name","direction":"desc"}}}}`)
	check("manual", add("new", "v:new"), add(nil, "u"), add("old", "v:old"))
}

func TestLegacyOrderPipelineBoardPositions(t *testing.T) {
	type obj = map[string]any
	files := fstest.MapFS{}
	sections := map[string][]byte{}
	for key, raw := range pipelineSections() {
		sections[strings.ReplaceAll(key, "Deal", "Order")] = []byte(strings.ReplaceAll(string(raw), "Deal", "Order"))
	}
	if err := preparePipelines(sections); err != nil {
		t.Fatal(err)
	}
	catalog := publishEntities(t, entityCatalog(t, files), files, sections)
	kept, stale := records.NewID(), records.NewID()
	rows, settings := obj{}, obj{}
	for id, column := range map[string]string{kept: "v:won", stale: "v:new"} {
		values := obj{"record_id": id, "status": "won", "pipeline": "11111111-1234-4123-a123-123456789013", "stageEnteredAt": "2026-02-01T04:05:06+03:00"}
		rows[id] = obj{"identity": obj{"id": id}, "values": values}
		settings["mp_kanban_position/"+id] = obj{"object_id": "Order", "status_field_id": "Order.status",
			"record_id": id, "column_key": column, "rank_value": 100}
	}
	sections["records:Order"], sections["settings"] = entityJSON(rows), entityJSON(settings)
	result, err := ConvertPresentation(catalog, sections)
	if err != nil || !slices.Equal(result.Warnings, []string{"legacy_board_inactive"}) ||
		!slices.Equal(result.BoardPositions, []BoardPosition{{"Order", "status", "v:won", kept, 100}}) {
		t.Fatal(err, result)
	}
	for _, row := range rows {
		values := property(row, "values")
		if err := PipelineValues("Order", sections, values); err != nil || values["status"] != "won" {
			t.Fatal(err, values)
		}
	}
}

func TestLegacyOrderBoardPositionWarnings(t *testing.T) {
	type obj = map[string]any
	catalog := entityCatalog(t, fstest.MapFS{"definition/objects/Order.json": {Data: []byte(`{"fields":{"status":{"type":"enum","settings":{"options":["new"]}}}}`)}})
	id, other := records.NewID(), records.NewID()
	position := func(record, field, column string) obj {
		return obj{"object_id": "Order", "status_field_id": "Order." + field, "record_id": record, "column_key": column, "rank_value": 100}
	}
	sections := map[string][]byte{
		"settings": entityJSON(obj{
			"mp_kanban_position/1": position(id, "status", "v:new"),
			"mp_kanban_position/2": position(id, "status", "v:new"),
			"mp_kanban_position/3": position(id, "name", "v:new"),
			"mp_kanban_position/4": position(records.NewID(), "status", "v:new"),
			"mp_kanban_position/5": position(other, "status", "v:new"),
		}),
		"records:Order": entityJSON(obj{id: obj{"values": obj{"status": "new"}}, other: obj{"values": obj{}}}),
	}
	result, err := ConvertPresentation(catalog, sections)
	if err != nil || len(result.WarningDetails) != 1 || !slices.Equal(result.BoardPositions, []BoardPosition{{"Order", "status", "v:new", id, 100}}) {
		t.Fatal(err, result)
	}
	w := result.WarningDetails[0]
	if w.Code != "legacy_board_position" || w.Count != 4 || !slices.Equal(w.Examples, []WarningLocation{
		{Object: "Order", Field: "name", Section: "kanban", Setting: "unsupportedField"},
		{Object: "Order", Field: "status", Section: "kanban", Setting: "duplicatePosition"},
		{Object: "Order", Field: "status", Section: "kanban", Setting: "missingRecord"},
		{Object: "Order", Field: "status", Section: "kanban", Setting: "unknownOption"},
	}) {
		t.Fatal(w)
	}
}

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
		name, column, status, reason string
		values                       obj
	}{
		{"own board", "v:" + stage, "in_progress", "", task(left, stage)},
		{"same stage UUID on another board", "v:" + stage, "completed", "", task(right, stage)},
		{"different stage with same role", "v:" + other, "in_progress", "", task(left, other)},
		{"backlog", "u", "open", "", obj{"boardId": nil, "stageId": nil, "completed": false}},
		{"completed backlog", "u", "completed", "", obj{"completed": true}},
		{"stale source even if both roles match", "v:" + stage, "", "columnMismatch", task(left, other)},
		{"unknown stage on this board", "v:" + left, "", "unknownOption", task(right, left)},
		{"missing board", "v:" + stage, "", "unknownOption", task(records.NewID(), stage)},
		{"stage without board", "v:" + stage, "", "unknownOption", obj{"stageId": stage}},
		{"board without stage", "u", "", "unknownOption", obj{"boardId": left}},
		{"stale backlog", "u", "", "columnMismatch", task(left, stage)},
		{"old stage for backlog", "v:" + stage, "", "columnMismatch", obj{"stageId": nil}},
		{"missing source stage", "v:" + stage, "", "unknownOption", obj{}},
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
			if tc.reason != "" {
				code := "legacy_board_position"
				if tc.reason == "columnMismatch" {
					code = "legacy_board_inactive"
				}
				if len(result.BoardPositions) != 0 || !slices.Equal(result.Warnings, []string{code}) || len(result.WarningDetails) != 1 {
					t.Fatal(result)
				}
				if !slices.Equal(result.WarningDetails[0].Examples, []WarningLocation{{Object: "Task", Field: "stageId", Section: "kanban", Setting: tc.reason}}) {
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
	for i, location := range []WarningLocation{
		{Object: "Task", Field: "dueAt", Section: "kanban"},
		{Object: "Task", Field: "stageId", Section: "kanban", Setting: "unknownOption"},
	} {
		if !slices.Equal(result.WarningDetails[i].Examples, []WarningLocation{location}) {
			t.Fatal(result.WarningDetails)
		}
	}
	if err := PrepareTaskSettings(&RestorePlan{Sections: sections}); err == nil {
		t.Fatal("duplicate task board accepted")
	}
}
