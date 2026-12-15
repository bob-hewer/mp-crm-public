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

func TestRestoreArchiveTaskBoardPositions(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	type obj = map[string]any
	admin, board, stage, other := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	ids := []string{records.NewID(), records.NewID(), records.NewID(), records.NewID(), records.NewID()}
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
		Columns: []presentation.Column{{Value: "in_progress"}, {Value: "open"}},
		Query:   records.Query{Fields: []string{"name", "status"}, Limit: 10},
	})
	if err != nil || page.BoardVersion != 1 || len(page.Columns) != 2 {
		t.Fatal(err, page)
	}
	// Both normal stages keep their original ranks. Equal ranks use the
	// regular ID tie-break, with no synthetic priority for either stage.
	for i, want := range [][]string{{ids[1], ids[2], ids[0]}, {ids[4], ids[3]}} {
		var got []string
		for _, row := range page.Columns[i].Items {
			got = append(got, row.ID)
		}
		if !slices.Equal(got, want) {
			t.Fatal(got, want)
		}
	}
}
