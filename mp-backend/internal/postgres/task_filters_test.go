package postgres

import (
	"encoding/json"
	"errors"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestTaskSmartFiltersRespectTagKeysAndAccess(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	reader := discussionMember(t, repo, admin, "reader@example.com")
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Reader", "key": "reader", "users": []any{map[string]any{"id": reader.SubjectID}},
	})
	grant := func(object string, fields ...string) {
		t.Helper()
		if err := repo.publishACL(ctx, admin, object, records.ObjectACL{Grants: []records.RoleGrant{
			{RoleID: role.ID, Action: "read", Scope: "all", Fields: fields},
		}}); err != nil {
			t.Fatal(err)
		}
	}
	grant("TaskList")
	grant("Task")
	catalog, err := repo.SaveTagCatalog(ctx, admin, records.TagCatalog{Items: []records.TagOption{
		{Key: "blue", Label: "Design", Color: "blue", Active: true},
		{Key: "blue2", Label: "Designs", Color: "blue", Active: true},
	}})
	if err != nil {
		t.Fatal(err)
	}
	filter := json.RawMessage(`{"field":"tags","op":"contains","value":"blue"}`)
	shared, err := repo.CreateView(ctx, admin, "Task", records.ViewSpec{
		Name: "Design", Scope: records.SharedView, SmartFilter: true, Filter: filter,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.CreateView(ctx, admin, "Task", records.ViewSpec{
		Name: "Private", Scope: records.PersonalView, SmartFilter: true, Filter: filter,
	}); err != nil {
		t.Fatal(err)
	}
	visible := []string{}
	for index, name := range []string{"Closed", "Team", "Studio"} {
		list := fCreate(t, repo, admin, "TaskList", map[string]any{"name": name, "private": index == 0})
		task := fCreate(t, repo, admin, "Task", map[string]any{
			"name": name, "listId": list.ID, "position": index, "tags": []any{"blue"},
		})
		if index > 0 {
			visible = append(visible, task.ID)
		}
	}
	fCreate(t, repo, admin, "Task", map[string]any{"name": "Design", "tags": []any{"blue2"}})
	if _, err := repo.SaveTagCatalog(ctx, reader, catalog); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("tag management without administrator access", err)
	}
	catalog.Items[0].Label, catalog.Items[0].Color = "Renamed", "orange"
	if _, err := repo.SaveTagCatalog(ctx, admin, catalog); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.SaveTagCatalog(ctx, admin, catalog); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("stale directory write", err)
	}
	views, err := repo.Views(ctx, reader, "Task")
	if err != nil || len(views.Items) != 1 || views.Items[0].ID != shared.ID || views.Items[0].Editable {
		t.Fatal("expected only the read-only shared filter", views, err)
	}
	query := tasks.Query{Scope: "all", Fields: []string{"name"}, Filter: views.Items[0].Filter, Limit: 1, IncludeTotal: true}
	for offset, id := range visible {
		query.Offset = offset
		page, err := repo.TaskWorkspace(ctx, reader, query)
		if err != nil || page.Total == nil || *page.Total != 2 || len(page.Items) != 1 || page.Items[0].ID != id ||
			(offset == 0) != (page.NextOffset != nil) {
			t.Fatal("unexpected authorized tag page", offset, page, err)
		}
	}
	grant("Task", "name")
	views, err = repo.Views(ctx, reader, "Task")
	if err != nil || len(views.Items) != 0 {
		t.Fatal("shared filter visible after loss of tag access", views, err)
	}
	query.Offset = 0
	if page, err := repo.TaskWorkspace(ctx, reader, query); err == nil {
		t.Fatal("tag predicate accepted after loss of tag access", page)
	}
}
