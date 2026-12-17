package postgres

import (
	"errors"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestTaskSingleContextAssignment(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, pipelineFiles(`{}`))
	create := func(object, name string) records.Row {
		t.Helper()
		return fCreate(t, repo, p, object, map[string]any{"name": name})
	}
	task := create("Task", "Send invoice")
	before, err := repo.TaskContexts(ctx, p, task.ID, 0)
	if err != nil || len(before.Items) != 0 || !before.CanAttach {
		t.Fatal("expected an available slot", before, err)
	}
	a, b := create("Deal", "Mix"), create("Deal", "Master")
	results := make(chan error, 2)
	for _, row := range []records.Row{a, b} {
		go func() {
			results <- repo.TaskContext(ctx, p, task.ID, task.Version, records.Ref{Object: "Deal", ID: row.ID}, false)
		}()
	}
	first, second := <-results, <-results
	if first != nil {
		first, second = second, first
	}
	if first != nil || !errors.Is(second, records.ErrForbidden) {
		t.Fatal("expected exactly one successful attachment", first, second)
	}
	got, err := repo.TaskContexts(ctx, p, task.ID, 0)
	if err != nil || got.CanAttach || len(got.Items) != 1 || got.Items[0].Removable || got.NextOffset != nil {
		t.Fatal("expected one fixed link", got, err)
	}
	var count int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM "+taskContexts+" WHERE task_id=$1", task.ID).Scan(&count); err != nil || count != 1 {
		t.Fatal("more than one link persisted", count, err)
	}
	ref := records.Ref{Object: "Deal", ID: got.Items[0].ID}
	for _, remove := range []bool{true, false} {
		if err := repo.TaskContext(ctx, p, task.ID, task.Version, ref, remove); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("modified a fixed link", remove, err)
		}
	}
}

func TestTaskSingleContextInheritedOwner(t *testing.T) {
	ctx := t.Context()
	spec := `{"settings":{"tasksEnabled":true,"titleField":"caption"},"fields":{"caption":{"type":"short_text"}}}`
	repo, pool, admin := aclRecordFixture(t, pipelineFiles(spec))
	type values = map[string]any
	create := func(object string, data values) records.Row {
		t.Helper()
		return fCreate(t, repo.RecordRepository, admin, object, data)
	}
	deal := create("Deal", values{"name": "Recording", "caption": "Release"})
	other := create("Deal", values{"name": "Previous", "caption": "Old"})
	roots, err := repo.TaskWorkspace(ctx, admin, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(roots.Items) != 1 {
		t.Fatal(roots, err)
	}
	root := roots.Items[0]
	child := create("Task", values{"name": "Mix", "parentTaskId": root.ID})
	leaf := create("Task", values{"name": "Export", "parentTaskId": child.ID})
	// Existing direct links from previous releases are retained, but
	// cannot override the inherited CRM owner.
	if _, err := pool.Exec(ctx, "INSERT INTO "+taskContexts+" (task_id,context_id) VALUES ($1,$2)", leaf.ID, other.ID); err != nil {
		t.Fatal(err)
	}
	for _, row := range []records.Row{root, child, leaf} {
		links, err := repo.TaskContexts(ctx, admin, row.ID, 0)
		if err != nil || len(links.Items) != 1 || links.Items[0].ID != deal.ID || links.Items[0].Title != "Release" || links.Items[0].Removable || links.CanAttach || links.NextOffset != nil {
			t.Fatal("wrong CRM owner", row.ID, links, err)
		}
	}
	if page, err := repo.TaskContexts(ctx, admin, leaf.ID, 1); err != nil || len(page.Items) != 0 || page.NextOffset != nil || page.CanAttach {
		t.Fatal("exposed another context", page, err)
	}
	peer := create("Task", values{"name": "Prepare", "parentTaskId": child.ID})
	if err := repo.TaskContext(ctx, admin, peer.ID, peer.Version, records.Ref{Object: "Deal", ID: other.ID}, false); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("overrode an inherited owner", err)
	}
	reader := discussionMember(t, repo, admin, "designer@example.com")
	role := create("Role", values{"key": "design", "name": "Design", "users": []any{values{"id": reader.SubjectID}}})
	for _, object := range []string{"Task", "Deal"} {
		acl := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "relate", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "all"}}}
		if object == "Task" {
			acl.Grants[0].FieldAccess = map[string]metadata.AccessLevel{"parentTask": metadata.AccessNone}
		}
		if err := repo.publishACL(ctx, admin, object, acl); err != nil {
			t.Fatal(err)
		}
	}
	for _, row := range []records.Row{leaf, peer} {
		if links, err := repo.TaskContexts(ctx, reader, row.ID, 0); err != nil || links.CanAttach || len(links.Items) != 0 {
			t.Fatal("hidden parent leaked or permitted replacement", links, err)
		}
	}
	var oldID string
	if err := pool.QueryRow(ctx, "SELECT context_id::text FROM "+taskContexts+" WHERE task_id=$1", leaf.ID).Scan(&oldID); err != nil || oldID != other.ID {
		t.Fatal("legacy link changed", oldID, err)
	}
}
