package postgres

import (
	"encoding/json"
	"slices"
	"testing"

	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

func TestRestoreArchiveOrderBoardPositions(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	type obj = map[string]any
	admin := records.NewID()
	ids := []string{records.NewID(), records.NewID(), records.NewID(), records.NewID(), records.NewID(), records.NewID()}
	slices.Sort(ids)
	row := func(id, created string, values obj) obj {
		values["record_id"] = id
		return obj{"identity": obj{"id": id, "version": 1, "created_by_user_id": admin, "created_at": created},
			"values": values, "relations": obj{}}
	}
	settings := obj{}
	position := func(index, rank int, column string) {
		key := `mp_kanban_position/["Order","Order.status","` + ids[index] + `"]`
		settings[key] = obj{"object_id": "Order", "status_field_id": "Order.status", "record_id": ids[index],
			"column_key": column, "rank_value": rank * 1_000_000}
	}
	// V1 exported four old ranks even though the cards had since moved
	// to completed. Two matching ranks take priority in the current column.
	position(0, 1, "v:in_progress")
	position(1, 2, "v:in_progress")
	position(4, 3, "v:in_progress")
	position(5, 4, "v:in_progress")
	position(2, 5, "v:completed")
	position(3, 5, "v:completed")
	archive := migrationArchive(t, obj{
		"access":       obj{},
		"records:User": obj{admin: row(admin, "2024-01-01T00:00:00Z", obj{"accountType": "human", "isSystemAdministrator": true})},
		"entity:Order": json.RawMessage(`{"formatVersion":2,"key":"Order","titleField":"name","fields":{
			"name":{"type":"short_text"},"status":{"type":"enum","config":{"options":["in_progress","completed"]}}},
			"ui":{"recordViews":{"kanban":{"enabled":true,"statusField":"status"}}}}`),
		"records:Order": obj{
			ids[0]: row(ids[0], "2025-01-02T00:00:00Z", obj{"name": "A", "status": "completed"}),
			ids[1]: row(ids[1], "2025-01-01T00:00:00Z", obj{"name": "B", "status": "completed"}),
			ids[2]: row(ids[2], "2025-01-04T00:00:00Z", obj{"name": "C", "status": "completed"}),
			ids[3]: row(ids[3], "2025-01-03T00:00:00Z", obj{"name": "D", "status": "completed"}),
			ids[4]: row(ids[4], "2025-01-06T00:00:00Z", obj{"name": "E", "status": "completed"}),
			ids[5]: row(ids[5], "2025-01-05T00:00:00Z", obj{"name": "F", "status": "completed"}),
		},
		"settings":            settings,
		"instancePreferences": obj{"records": obj{"Order": obj{"sort": obj{"field": "name", "direction": "asc"}}}},
	})
	process := func(digest string) (transfer.Review, error) {
		return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
	}
	preview, err := process("")
	if err != nil || len(preview.Warnings)+len(preview.WarningDetails) != 0 {
		t.Fatal(err, preview.WarningDetails)
	}
	receipt, err := process(preview.Digest)
	if err != nil || len(receipt.Warnings)+len(receipt.WarningDetails) != 0 {
		t.Fatal(err, receipt.WarningDetails)
	}
	f.launch(t)
	workspace, err := f.db.Accounts().ReadPreferences(ctx, f.actor, preferences.Workspace)
	if err != nil {
		t.Fatal(err)
	}
	var view struct {
		Tabs struct {
			Board struct{ BoardOrder, GroupBy string }
			Table struct{ Sort []records.QuerySort }
		}
	}
	if err := json.Unmarshal(workspace.Defaults.Values["recordViews.Order"], &view); err != nil ||
		view.Tabs.Board.BoardOrder != "manual" || view.Tabs.Board.GroupBy != "status" ||
		!slices.Equal(view.Tabs.Table.Sort, []records.QuerySort{{Field: "name"}}) {
		t.Fatal(err, view)
	}
	board := presentation.Board{Object: "Order", GroupBy: view.Tabs.Board.GroupBy, Manual: true,
		Columns: []presentation.Column{{Value: "completed"}}, Query: records.Query{Fields: []string{"name", "status"}, Limit: 2}}
	for i, want := range [][]string{{ids[3], ids[2]}, {ids[1], ids[0]}, {ids[5], ids[4]}} {
		page, err := f.repo.Kanban(ctx, f.actor, board)
		if err != nil || len(page.Columns) != 1 || len(page.Columns[0].Items) != 2 {
			t.Fatal(err, page)
		}
		items := page.Columns[0].Items
		if items[0].ID != want[0] || items[1].ID != want[1] || (page.Columns[0].NextCursor == "") != (i == 2) {
			t.Fatal(want, page)
		}
		board.Columns[0].Cursor = page.Columns[0].NextCursor
	}
}

func TestRestoreArchiveTaskBoardPositions(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	type obj = map[string]any
	admin, board, stage, other := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	ids := []string{records.NewID(), records.NewID(), records.NewID(), records.NewID(), records.NewID(), records.NewID(), records.NewID()}
	slices.Sort(ids)
	row := func(id string, values obj) obj {
		values["record_id"] = id
		return obj{"identity": obj{"id": id, "version": 1, "created_by_user_id": admin}, "values": values, "relations": obj{}}
	}
	position := func(index int, column string, rank int) obj {
		return obj{"object_id": "Task", "status_field_id": "Task.stageId", "record_id": ids[index], "column_key": column, "rank_value": rank}
	}
	archive := migrationArchive(t, obj{
		"access":       obj{},
		"records:User": obj{admin: row(admin, obj{"accountType": "human", "displayName": "Owner", "isSystemAdministrator": true})},
		"records:Task": obj{
			ids[0]: row(ids[0], obj{"name": "First", "boardId": board, "stageId": stage}),
			ids[1]: row(ids[1], obj{"name": "Second", "boardId": board, "stageId": stage}),
			ids[2]: row(ids[2], obj{"name": "Third", "boardId": board, "stageId": other}),
			ids[3]: row(ids[3], obj{"name": "Fourth", "completed": false}),
			ids[4]: row(ids[4], obj{"name": "Fifth", "completed": false}),
			ids[5]: row(ids[5], obj{"name": "Unsuccessful", "completed": true, "taskOutcome": "failure"}),
			ids[6]: row(ids[6], obj{"name": "Cancelled", "completed": false, "workflowStatus": "cancelled", "taskOutcome": "failure"}),
		},
		"settings": obj{
			"mp_task_board/1": obj{"id": board, "list_id": records.NewID(), "definition": obj{
				"id": board, "name": "Delivery", "stages": []obj{{"id": stage, "role": "normal"}, {"id": other, "role": "normal"}},
			}},
			"mp_kanban_board/1":    obj{"object_id": "Task", "status_field_id": "Task.stageId", "version": 5},
			"mp_kanban_position/1": position(0, "v:"+stage, 300),
			"mp_kanban_position/2": position(1, "v:"+stage, 100),
			"mp_kanban_position/3": position(2, "v:"+other, 100),
			"mp_kanban_position/4": position(3, "u", 200),
			"mp_kanban_position/5": position(4, "u", 100),
			"mp_kanban_position/6": position(5, "u", 400),
			"mp_kanban_position/7": position(6, "u", 300),
		},
		"instancePreferences": obj{"records": obj{"Task": obj{"sort": obj{"field": "name", "direction": "desc"}}}},
	})
	process := func(digest string) (transfer.Review, error) {
		return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
	}
	preview, err := process("")
	if err != nil || !slices.Equal(preview.Warnings, []string{"legacy_task_settings"}) || len(preview.WarningDetails) != 1 {
		t.Fatal(err, preview.WarningDetails)
	}
	if !slices.Equal(preview.WarningDetails[0].Examples, []transfer.WarningLocation{{Object: "Task", Section: "kanban", Setting: "stages"}}) {
		t.Fatal(preview.WarningDetails)
	}
	if _, err := process(preview.Digest); err != nil {
		t.Fatal(err)
	}
	f.launch(t)
	workspace, err := f.db.Accounts().ReadPreferences(ctx, f.actor, preferences.Workspace)
	if err != nil {
		t.Fatal(err)
	}
	var view struct {
		Tabs struct {
			Board struct{ BoardOrder, GroupBy string }
		}
	}
	if err := json.Unmarshal(workspace.Defaults.Values["recordViews.Task"], &view); err != nil ||
		view.Tabs.Board.BoardOrder != "manual" || view.Tabs.Board.GroupBy != "status" {
		t.Fatal(err, view)
	}
	page, err := f.repo.Kanban(ctx, f.actor, presentation.Board{
		Object: "Task", GroupBy: view.Tabs.Board.GroupBy, Manual: true,
		Columns: []presentation.Column{{Value: "in_progress"}, {Value: "open"}, {Value: "cancelled"}},
		Query:   records.Query{Fields: []string{"name", "status", "outcome"}, Limit: 10},
	})
	if err != nil || page.BoardVersion != 1 || len(page.Columns) != 3 {
		t.Fatal(err, page)
	}
	// Both normal stages keep their original ranks. Equal ranks use the
	// regular ID tie-break, with no synthetic priority for either stage.
	for i, want := range [][]string{{ids[1], ids[2], ids[0]}, {ids[4], ids[3]}, {ids[6], ids[5]}} {
		var got []string
		for _, row := range page.Columns[i].Items {
			if row.Values["outcome"] != nil {
				t.Fatal("technical task outcome copied into result text", row)
			}
			got = append(got, row.ID)
		}
		if !slices.Equal(got, want) {
			t.Fatal(got, want)
		}
	}
}
