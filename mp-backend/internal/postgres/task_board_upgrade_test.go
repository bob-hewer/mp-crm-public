package postgres

import (
	"slices"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

func checkSeededTaskStages(t *testing.T, rows []records.Row, boards ...string) {
	t.Helper()
	if len(rows) != len(boards)*len(initialTaskStages) {
		t.Fatal("unexpected number of default columns", rows)
	}
	seen := map[string]map[int64]bool{}
	for _, row := range rows {
		board, _ := row.Values["boardId"].(string)
		position, ok := row.Values["position"].(int64)
		if !slices.Contains(boards, board) || !ok || position < 0 || position >= int64(len(initialTaskStages)) || seen[board][position] {
			t.Fatal("unexpected column placement", row)
		}
		expected := initialTaskStages[position]
		if row.Values["name"] != expected.Name || row.Values["outcome"] != expected.Outcome || row.Values["createdById"] != iam.SystemUserID {
			t.Fatal("invalid default column", row)
		}
		if seen[board] == nil {
			seen[board] = map[int64]bool{}
		}
		seen[board][position] = true
	}
}

func TestTaskBoardOwnerUpgrade(t *testing.T) {
	ctx := t.Context()
	db := &Service{sessionPool: testmetadata.Database(t)}
	next, err := metadata.Load(resources.Factory(), pipelineFiles(`{"settings":{"tasksEnabled":true}}`))
	if err != nil {
		t.Fatal(err)
	}
	defs := next.Definitions()
	color, protected := defs.Protection["objects/TaskStage"].Fields["color"]
	if !protected || !color.Visible || color.Open {
		t.Fatal("task stage color must be visible and protected in the factory catalog")
	}
	delete(defs.Objects["TaskStage"].Fields, "color")
	delete(defs.Protection["objects/TaskStage"].Fields, "color")
	limit, protected := defs.Protection["objects/TaskBoard"].Fields["wipLimitPerAssignee"]
	if !protected || !limit.Visible || limit.Open {
		t.Fatal("board assignee limits must be visible and protected in the factory catalog")
	}
	for _, field := range []string{"list", "crmObject", "wipLimitPerAssignee"} {
		delete(defs.Objects["TaskBoard"].Fields, field)
		delete(defs.Objects["TaskBoard"].Relations, field)
		delete(defs.Protection["objects/TaskBoard"].Fields, field)
	}
	old, err := metadata.Compile(defs)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.PublishCatalog(ctx, old, true); err != nil {
		t.Fatal(err)
	}
	accounts := db.Accounts()
	if err := iam.NewRegistration(accounts).Register(ctx, "boardadmin", "test boards upgrade", nil); err != nil {
		t.Fatal(err)
	}
	user, _, err := accounts.Credential(ctx, "boardadmin")
	if err != nil {
		t.Fatal(err)
	}
	actor := iam.Principal{SubjectID: user}
	prior := newACLFixture(db, old, nil).RecordRepository
	type values = map[string]any
	legacy := fCreate(t, prior, actor, "TaskBoard", values{"name": "Shared", "wipLimit": 3})
	stage := fCreate(t, prior, actor, "TaskStage", values{"name": "Queued", "boardId": legacy.ID, "position": 2})
	pinned := fCreate(t, prior, actor, "TaskList", values{"name": "Release", "boardId": legacy.ID})
	active := fCreate(t, prior, actor, "TaskList", values{"name": "Design", "private": true})
	archived := fCreate(t, prior, actor, "TaskList", values{"name": "Archived"})
	if err = prior.Delete(ctx, actor, "TaskList", archived.ID, archived.Version); err != nil {
		t.Fatal(err)
	}
	publish := func() *RecordRepository {
		t.Helper()
		if err = db.PublishCatalog(ctx, next, false); err != nil {
			t.Fatal(err)
		}
		db.PrepareRecordModel(next)
		return newACLFixture(db, next, nil).RecordRepository
	}
	repo := publish()
	boards, err := repo.List(ctx, actor, "TaskBoard", records.ListOptions{Limit: 10})
	if err != nil || len(boards) != 3 {
		t.Fatal("expected legacy, list and CRM boards only", boards, err)
	}
	var listBoard, crmBoard records.Row
	for _, board := range boards {
		switch {
		case board.ID == legacy.ID:
			if board.Values["listId"] != nil || board.Values["name"] != "Shared" || board.Version != legacy.Version {
				t.Fatal("changed the legacy board", board)
			}
		case board.Values["listId"] == active.ID:
			listBoard = board
		case board.Values["crmObject"] == "Deal":
			crmBoard = board
		}
	}
	for _, board := range []records.Row{listBoard, crmBoard} {
		if board.Values["name"] != defaultTaskBoardName || board.Version != 1 || board.Values["createdById"] != iam.SystemUserID {
			t.Fatal("invalid default board", board)
		}
	}
	if _, err := repo.Update(ctx, actor, "TaskBoard", crmBoard.ID, records.Change{Version: crmBoard.Version, Values: values{"name": "Studio"}}); err != nil {
		t.Fatal(err)
	}
	repo = publish()
	boards, err = repo.List(ctx, actor, "TaskBoard", records.ListOptions{Limit: 10})
	if err != nil || len(boards) != 3 {
		t.Fatal("republishing created another board", boards, err)
	}
	stages, err := repo.List(ctx, actor, "TaskStage", records.ListOptions{Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	checkSeededTaskStages(t, slices.DeleteFunc(stages, func(row records.Row) bool { return row.ID == stage.ID }), listBoard.ID, crmBoard.ID)
	got, err := repo.Get(ctx, actor, "TaskStage", stage.ID)
	if err != nil || got.Version != stage.Version || got.Values["name"] != "Queued" || got.Values["color"] != nil {
		t.Fatal("legacy stage was changed", got, err)
	}
	got, err = repo.Update(ctx, actor, "TaskStage", stage.ID, records.Change{Version: got.Version, Values: values{"color": "lime"}})
	if err != nil || got.Values["color"] != "lime" || got.Values["boardId"] != legacy.ID {
		t.Fatal("legacy stage color cannot be saved", got, err)
	}
	limited, err := repo.Update(ctx, actor, "TaskBoard", legacy.ID, records.Change{
		Version: legacy.Version, Values: values{"wipLimitPerAssignee": 2},
	})
	if err != nil || limited.Values["wipLimit"] != int64(3) || limited.Values["wipLimitPerAssignee"] != int64(2) {
		t.Fatal("adding the assignee limit changed the existing board limit", limited, err)
	}
	updated, err := repo.Get(ctx, actor, "TaskBoard", crmBoard.ID)
	if err != nil || updated.Values["name"] != "Studio" {
		t.Fatal(updated, err)
	}
	saved, err := repo.Get(ctx, actor, "TaskList", pinned.ID)
	if err != nil || saved.Values["boardId"] != legacy.ID {
		t.Fatal(saved, err)
	}
}

func TestRestoreArchiveTaskBoardOwners(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	type obj = map[string]any
	admin, list, empty := records.NewID(), records.NewID(), records.NewID()
	first, second, crm := records.NewID(), records.NewID(), records.NewID()
	row := func(id string, values obj) obj {
		values["record_id"] = id
		return obj{"identity": obj{"id": id, "version": 1, "created_by_user_id": admin}, "values": values, "relations": obj{}}
	}
	board := func(id, owner, name string) obj {
		return obj{"id": id, "list_id": owner, "definition": obj{"id": id, "name": name}}
	}
	archive := migrationArchive(t, obj{
		"access":       obj{},
		"records:User": obj{admin: row(admin, obj{"accountType": "human", "displayName": "Owner", "isSystemAdministrator": true})},
		"entity:Deal": obj{"key": "Deal", "formatVersion": 2, "titleField": "name", "ui": obj{"tasksEnabled": true},
			"fields": obj{"name": obj{"type": "short_text", "required": true}}},
		"records:TaskList": obj{list: row(list, obj{"name": "Release"}), empty: row(empty, obj{"name": "Artwork"})},
		"settings": obj{
			"mp_task_board_list/1": obj{"list_id": list, "record_owner": list},
			"mp_task_board_list/2": obj{"list_id": "Deal", "crm_owner": "Deal"},
			"mp_task_board/1":      board(first, list, "Tracking"),
			"mp_task_board/2":      board(second, list, "Mix"),
			"mp_task_board/3":      board(crm, "Deal", "Studio"),
		},
	})
	process := func(digest string) (transfer.Review, error) {
		return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
	}
	preview, err := process("")
	if err != nil {
		t.Fatal(err, records.ValidationIssues(err))
	}
	if rows, err := f.repo.List(ctx, f.actor, "TaskBoard", records.ListOptions{Limit: 10}); err != nil || len(rows) != 0 {
		t.Fatal("preview leaked boards", rows, err)
	}
	if _, err = process(preview.Digest); err != nil {
		t.Fatal(err)
	}
	f.launch(t)
	boards, err := f.repo.List(ctx, f.actor, "TaskBoard", records.ListOptions{Limit: 10})
	if err != nil || len(boards) != 4 {
		t.Fatal("expected three imported boards and one missing list board", boards, err)
	}
	var created string
	for _, item := range boards {
		switch item.ID {
		case first, second:
			if item.Values["listId"] != list || item.Values["crmObject"] != nil {
				t.Fatal("lost list ownership", item)
			}
		case crm:
			if item.Values["crmObject"] != "Deal" || item.Values["name"] != "Studio" || item.Values["listId"] != nil {
				t.Fatal("lost CRM ownership", item)
			}
		default:
			if item.Values["listId"] != empty || item.Values["name"] != defaultTaskBoardName {
				t.Fatal("unnecessary default", item)
			}
			created = item.ID
		}
	}
	stages, err := f.repo.List(ctx, f.actor, "TaskStage", records.ListOptions{Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	checkSeededTaskStages(t, stages, created)
}
