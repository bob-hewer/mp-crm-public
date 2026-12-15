package transfer

import (
	"cmp"
	"fmt"
	"math"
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
	stale := func(value any, saved, current string) WarningLocation {
		p := add(value, saved)
		return WarningLocation{Object: "Order", Field: "status", Section: "kanban", Setting: "columnMismatch",
			RecordID: p.Record, SavedColumn: saved, CurrentColumn: current}
	}
	examples := []WarningLocation{
		stale("new", "v:old", "v:new"), stale("old", "v:new", "v:old"),
		stale(nil, "v:new", "u"), stale("new", "u", "v:new"),
	}
	slices.SortFunc(examples, compareLocations)
	check := func(want ...BoardPosition) {
		t.Helper()
		sections["records:Order"], sections["settings"] = entityJSON(rows), entityJSON(settings)
		result, err := ConvertPresentation(catalog, sections)
		if err != nil || !slices.Equal(result.BoardPositions, want) || len(result.WarningDetails) != 1 || len(result.Preferences) != 1 {
			t.Fatal(err, result)
		}
		w := result.WarningDetails[0]
		if w.Code != "legacy_board_inactive" || w.Count != 4 || !slices.Equal(w.Examples, examples) {
			t.Fatal(w)
		}
		if doc := string(result.Preferences[0].Values["recordViews.Order"]); !strings.Contains(doc, `"boardOrder":"manual"`) {
			t.Fatal(doc)
		}
	}
	check()
	delete(sections, "instancePreferences")
	check()
	sections["instancePreferences"] = []byte(`{"records":{"Order":{"sort":{"field":"name","direction":"desc"}}}}`)
	check(add("new", "v:new"), add(nil, "u"), add("old", "v:old"))
}

func TestLegacyOrderBoardCreationOrder(t *testing.T) {
	type obj = map[string]any
	catalog := entityCatalog(t, fstest.MapFS{"definition/objects/Order.json": {Data: []byte(`{"fields":{"status":{"type":"enum","settings":{"options":["new","closed"]}}}}`)}})
	ids := make([]string, 9)
	for i := range ids {
		ids[i] = records.NewID()
	}
	slices.Sort(ids)
	rows := obj{}
	for i, created := range []string{
		"2026-03-01T10:00:00Z", "2026-03-01T09:00:00+01:00", "2026-03-01T09:00:00Z", "2026-03-01T11:00:00+03:00",
		"2026-03-01T07:00:00Z", "2026-03-01T10:00:00Z", "2026-03-01T09:00:00Z", "2026-03-01T08:00:00Z", "2026-03-01T07:00:00Z",
	} {
		identity := obj{"id": ids[i], "created_at": created}
		values := obj{"record_id": ids[i], "status": "new"}
		if i >= 6 {
			values["status"] = nil
		}
		if i == 8 {
			identity["deleted_at"] = "2026-03-02T09:00:00Z"
		}
		rows[ids[i]] = obj{"identity": identity, "values": values}
	}
	sections := map[string][]byte{
		"records:Order":       entityJSON(rows),
		"instancePreferences": []byte(`{"records":{"Order":{"sort":{"field":"name","direction":"desc"}}}}`),
	}
	result, err := ConvertPresentation(catalog, sections)
	if err != nil || len(result.BoardPositions) != 0 {
		t.Fatal("no board", err, result)
	}
	sections["entity:Order"] = []byte(`{"key":"Order","ui":{"recordViews":{"kanban":{"enabled":true,"statusField":"status"}}}}`)
	check := func(want []int) {
		t.Helper()
		result, err := ConvertPresentation(catalog, sections)
		if err != nil || len(result.BoardPositions) != 8 || len(result.Preferences) != 1 {
			t.Fatal(err, result)
		}
		doc := string(result.Preferences[0].Values["recordViews.Order"])
		if !strings.Contains(doc, `"boardOrder":"manual"`) || !strings.Contains(doc, `"sort":[{"field":"name","desc":true}]`) {
			t.Fatal(doc)
		}
		slices.SortFunc(result.BoardPositions, func(a, b BoardPosition) int {
			return cmp.Or(strings.Compare(a.Column, b.Column), cmp.Compare(a.Rank, b.Rank), strings.Compare(a.Record, b.Record))
		})
		for i, index := range append([]int{7, 6}, want...) {
			p := result.BoardPositions[i]
			column := "v:new"
			if i < 2 {
				column = "u"
			}
			if p.Object != "Order" || p.Field != "status" || p.Column != column || p.Record != ids[index] || p.Rank <= 0 {
				t.Fatal(i, index, result.BoardPositions)
			}
		}
	}
	// No settings section. The main v1 board ignored the table's sort.
	check([]int{4, 1, 3, 2, 0, 5})
	position := func(index int, column string, rank int64) obj {
		return obj{"object_id": "Order", "status_field_id": "Order.status", "record_id": ids[index], "column_key": column, "rank_value": rank}
	}
	sections["settings"] = entityJSON(obj{
		"mp_kanban_position/0": position(0, "v:closed", 1),
		"mp_kanban_position/2": position(2, "v:new", 100),
		"mp_kanban_position/3": position(3, "v:new", 100),
		"mp_kanban_position/4": position(4, "v:new", math.MaxInt64),
	})
	// Stale rank one is ignored. The valid tie uses timestamps, with
	// unranked records last even if the old rank space is exhausted.
	check([]int{3, 2, 4, 1, 0, 5})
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
		{"unsuccessful CRM root", "u", "cancelled", "", obj{"isCrmRoot": true, "completed": true, "taskOutcome": "failure"}},
		{"cancelled workflow", "u", "cancelled", "", obj{"completed": false, "workflowStatus": "cancelled", "taskOutcome": "failure"}},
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
				want := WarningLocation{Object: "Task", Field: "stageId", Section: "kanban", Setting: tc.reason}
				if tc.reason == "columnMismatch" {
					code = "legacy_board_inactive"
					want.RecordID, want.SavedColumn, want.CurrentColumn = id, tc.column, "u"
					if stageID, ok := tc.values["stageId"].(string); ok {
						want.CurrentColumn = "v:" + stageID
					}
				}
				if len(result.BoardPositions) != 0 || !slices.Equal(result.Warnings, []string{code}) || len(result.WarningDetails) != 1 {
					t.Fatal(result)
				}
				if !slices.Equal(result.WarningDetails[0].Examples, []WarningLocation{want}) {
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

func TestLegacyTaskOutcomeBoard(t *testing.T) {
	catalog := entityCatalog(t, fstest.MapFS{})
	type obj = map[string]any
	task, stage, board := records.NewID(), records.NewID(), records.NewID()
	sections := map[string][]byte{
		"entity:Task": []byte(`{"key":"Task","ui":{"recordViews":{"kanban":{"enabled":true,"statusField":"taskOutcome","columnOptions":["failure","open"]}}}}`),
		"settings": entityJSON(obj{
			"mp_task_board/1": obj{"id": board, "list_id": records.NewID(), "definition": obj{
				"id": board, "name": "Board", "stages": []obj{{"id": stage, "role": "normal"}},
			}},
			"mp_kanban_position/1": obj{"object_id": "Task", "status_field_id": "Task.taskOutcome", "record_id": task,
				"column_key": "v:open", "rank_value": 125},
		}),
		"records:Task": entityJSON(obj{task: obj{"values": obj{"taskOutcome": "open", "boardId": board, "stageId": stage}}}),
	}
	result, err := ConvertPresentation(catalog, sections)
	want := BoardPosition{"Task", "status", "v:in_progress", task, 125}
	if err != nil || len(result.WarningDetails) != 0 || !slices.Equal(result.BoardPositions, []BoardPosition{want}) || len(result.Preferences) != 1 {
		t.Fatal(err, result)
	}
	doc := string(result.Preferences[0].Values["recordViews.Task"])
	if !strings.Contains(doc, `"hidden":["completed"]`) || !strings.Contains(doc, `"laneOrder":["cancelled","open","in_progress"]`) {
		t.Fatal(doc)
	}
	settings, err := sectionRows(sections, "settings")
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"mp_kanban_position/0", "mp_kanban_position/2"} {
		settings[key] = obj{"object_id": "Task", "status_field_id": "Task.stageId", "record_id": task,
			"column_key": "v:" + stage, "rank_value": 300}
		sections["settings"] = entityJSON(settings)
		result, err = ConvertPresentation(catalog, sections)
		want.Rank = 300
		if err != nil || len(result.WarningDetails) != 1 || !slices.Equal(result.BoardPositions, []BoardPosition{want}) {
			t.Fatal(err, result)
		}
		requireLayoutWarning(t, result, "legacy_board_position", WarningLocation{Object: "Task", Field: "taskOutcome", Section: "kanban", Setting: "duplicatePosition"})
		delete(settings, key)
	}
}

func TestLegacyTaskOutcomeBoardVisibility(t *testing.T) {
	catalog := entityCatalog(t, fstest.MapFS{})
	sections := map[string][]byte{
		"entity:Task": []byte(`{"key":"Task","ui":{"recordViews":{"kanban":{"enabled":true,
			"statusField":"taskOutcome","columnOptions":["failure","open"]}}}}`),
		"instancePreferences": []byte(`{"records":{"Task":{"hiddenKanbanColumns":["open","success","__null"]}}}`),
		"preferences": entityJSON(map[string]any{"mp_user_preference/1": map[string]string{
			"user_id": records.NewID(), "values_json": `{"records":{"Task":{"hiddenKanbanColumns":["failure","success"]}}}`,
		}}),
	}
	result, err := ConvertPresentation(catalog, sections)
	if err != nil || len(result.Preferences) != 2 || len(result.Warnings) != 0 {
		t.Fatal(err, result.Warnings)
	}
	for i, want := range []string{`"hidden":["completed","open","in_progress",null]`, `"hidden":["completed","cancelled"]`} {
		got := string(result.Preferences[i].Values["recordViews.Task"])
		if !strings.Contains(got, `"groupBy":"status"`) || !strings.Contains(got, want) {
			t.Errorf("missing %s from %s", want, got)
		}
	}
	sections["entity:Task"] = []byte(`{"key":"Task","ui":{"recordViews":{"kanban":{"enabled":true,"statusField":"priority"}}}}`)
	sections["instancePreferences"] = []byte(`{"records":{"Task":{"hiddenKanbanColumns":["urgent"]}}}`)
	delete(sections, "preferences")
	result, err = ConvertPresentation(catalog, sections)
	if err != nil || len(result.Preferences) != 1 || len(result.Warnings) != 0 ||
		!strings.Contains(string(result.Preferences[0].Values["recordViews.Task"]), `"hidden":["urgent"]`) {
		t.Fatal("priority board must keep its own option keys", err, result)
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
