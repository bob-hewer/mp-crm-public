package postgres

import (
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

func TestTaskFieldScopes(t *testing.T) {
	ctx := t.Context()
	type values = map[string]any
	repo, _, admin := aclRecordFixture(t, pipelineFiles(`{"settings":{"tasksEnabled":true}}`))
	repo.service.PrepareRecordModel(repo.catalog)
	row := fCreate(t, repo.RecordRepository, admin, "Task", values{"name": "Existing"})
	list := fCreate(t, repo.RecordRepository, admin, "TaskList", values{"name": "Studio", "private": true})
	board := fCreate(t, repo.RecordRepository, admin, "TaskBoard", values{"name": "Tracking", "listId": list.ID})
	publish := func(scope string) error {
		t.Helper()
		raw := json.RawMessage(fmt.Sprintf(`{"fields":{"note":{"type":"short_text"},"mic":{"type":"integer"},"cost":{"type":"integer"}},
			"settings":{"taskFieldScopes":{"note":%q,"mic":"board:%s","cost":"crm:Deal"}}}`, scope, board.ID))
		candidate, err := metadata.LoadObjects(resources.Factory(), repo.files, map[string]json.RawMessage{"Task": raw})
		if err != nil {
			t.Fatal(err)
		}
		if err := repo.service.PublishObjectDefinitions(ctx, candidate, repo.catalog.Digest(), admin); err != nil {
			return err
		}
		repo.files["definition/objects/Task.json"] = &fstest.MapFile{Data: raw}
		repo.catalog = candidate
		repo.service.PrepareRecordModel(candidate)
		return nil
	}
	for _, invalid := range []string{"list:" + records.NewID(), "board:" + list.ID, "crm:Task"} {
		err := publish(invalid)
		issue, ok := metadata.ObjectChangeIssue(err)
		if !errors.Is(err, metadata.ErrInvalidChange) || !ok || issue.Path != "/settings/taskFieldScopes/note" {
			t.Fatalf("invalid scope %s: %v, %v", invalid, issue, err)
		}
	}
	if err := publish("inbox"); err != nil {
		t.Fatal(err)
	}
	saved, err := repo.Update(ctx, admin, "Task", row.ID, records.Change{Version: row.Version, Values: values{"note": "Recorded"}})
	if err != nil {
		t.Fatal(err)
	}
	if err := publish("list:" + list.ID); err != nil {
		t.Fatal(err)
	}
	stored, err := repo.Get(ctx, admin, "Task", row.ID)
	if err != nil || stored.Version != saved.Version || stored.Values["note"] != "Recorded" || stored.Values["name"] != "Existing" {
		t.Fatal("scope must not rewrite or erase an existing value", stored, err)
	}
	view, err := repo.RecordSchema(ctx, admin, "Task")
	if err != nil || view.TaskFieldScopes["note"] != "list:"+list.ID || view.TaskFieldScopes["mic"] != "board:"+board.ID ||
		view.TaskFieldScopes["cost"] != "crm:Deal" {
		t.Fatal("admin scope", view.TaskFieldScopes, err)
	}
	reader := discussionMember(t, repo, admin, "member@example.com")
	role := fCreate(t, repo.RecordRepository, admin, "Role", values{"key": "viewer", "name": "Viewer", "users": []any{values{"id": reader.SubjectID}}})
	for _, object := range []string{"Task", "TaskList", "TaskBoard"} {
		grant := records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all"}
		if object == "Task" {
			grant.FieldAccess = map[string]metadata.AccessLevel{"cost": metadata.AccessNone}
		}
		if err := repo.publishACL(ctx, admin, object, records.ObjectACL{Grants: []records.RoleGrant{grant}}); err != nil {
			t.Fatal(err)
		}
	}
	page, err := repo.EditorPage(ctx, reader, "Task", "", nil, "")
	if err != nil || len(page.Schema.TaskFieldScopes) != 2 || page.Schema.TaskFieldScopes["note"] != "hidden" ||
		page.Schema.TaskFieldScopes["mic"] != "hidden" {
		t.Fatal("private scope", page.Schema.TaskFieldScopes, err)
	}
	_, err = repo.Update(ctx, admin, "TaskList", list.ID, records.Change{
		Version: list.Version, Values: values{"members": []any{values{"id": reader.SubjectID}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	refreshed, err := repo.EditorPage(ctx, reader, "Task", "", nil, page.ETag)
	if err != nil || refreshed.Unchanged || refreshed.Schema.TaskFieldScopes["note"] != "list:"+list.ID ||
		refreshed.Schema.TaskFieldScopes["mic"] != "board:"+board.ID {
		t.Fatal("stale private scope", refreshed.Schema.TaskFieldScopes, err)
	}
}
