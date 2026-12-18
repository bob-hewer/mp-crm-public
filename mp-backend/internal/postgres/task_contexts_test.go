package postgres

import (
	"errors"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestTaskContextMembership(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, pipelineFiles(scheduledDeal))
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
	for range 2 {
		if err := <-results; err != nil {
			t.Fatal("parallel attachment", err)
		}
	}
	ref := records.Ref{Object: "Deal", ID: a.ID}
	if err := repo.TaskContext(ctx, p, task.ID, task.Version, ref, false); err != nil {
		t.Fatal("attachment retry", err)
	}
	got, err := repo.TaskContexts(ctx, p, task.ID, 0)
	if err != nil || !got.Multiple || !got.CanAttach || len(got.Items) != 2 || !got.Items[0].Removable ||
		!got.Items[1].Removable || got.NextOffset != nil || got.Scope != "inbox" {
		t.Fatal("expected editable references", got, err)
	}
	for _, query := range []tasks.Query{{Scope: "crm", Object: "Deal"}, {Scope: "card", Object: "Deal", ID: a.ID}} {
		page, err := repo.TaskWorkspace(ctx, p, query)
		if err != nil {
			t.Fatal(err)
		}
		for _, row := range page.Items {
			if row.ID == task.ID {
				t.Fatal("ordinary link placed a task in the CRM tree", query)
			}
		}
	}
	if err := repo.TaskContext(ctx, p, task.ID, task.Version+1, ref, true); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("stale removal", err)
	}
	for range 2 {
		if err := repo.TaskContext(ctx, p, task.ID, task.Version, ref, true); err != nil {
			t.Fatal("removal", err)
		}
	}
	got, err = repo.TaskContexts(ctx, p, task.ID, 0)
	if err != nil || !got.Multiple || !got.CanAttach || len(got.Items) != 1 || got.Items[0].ID != b.ID {
		t.Fatal("only the chosen reference should disappear", got, err)
	}
	// Page repeated names by identity, not title. Only live records count.
	for range records.DefaultPageSize {
		row := create("Deal", "Release")
		if _, err := pool.Exec(ctx, "INSERT INTO "+taskContexts+" (task_id,context_id) VALUES ($1,$2)", task.ID, row.ID); err != nil {
			t.Fatal(err)
		}
	}
	got, err = repo.TaskContexts(ctx, p, task.ID, 0)
	if err != nil || len(got.Items) != records.DefaultPageSize || got.NextOffset == nil || *got.NextOffset != len(got.Items) {
		t.Fatal("first page", got, err)
	}
	next, err := repo.TaskContexts(ctx, p, task.ID, *got.NextOffset)
	if err != nil || len(next.Items) != 1 || next.Items[0].ID <= got.Items[len(got.Items)-1].ID || next.NextOffset != nil {
		t.Fatal("continuation", next, err)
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
		if err != nil || len(links.Items) != 1 || links.Items[0].ID != deal.ID || links.Items[0].Title != "Release" || links.Multiple || links.Items[0].Removable || links.CanAttach || links.NextOffset != nil {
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
	create("TaskBoard", values{"name": "Sessions", "crmObject": "Deal"})
	for _, object := range []string{"Task", "Deal", "TaskBoard"} {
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
		query := records.Query{CandidateField: "board", Source: &records.QuerySource{Object: "Task", ID: row.ID}, IncludeTotal: true}
		if page, err := repo.Query(ctx, reader, "TaskBoard", query); err != nil || len(page.Items) != 0 || page.Total == nil || *page.Total != 0 {
			t.Fatal("CRM boards revealed a hidden parent", page, err)
		}
	}
	var oldID string
	if err := pool.QueryRow(ctx, "SELECT context_id::text FROM "+taskContexts+" WHERE task_id=$1", leaf.ID).Scan(&oldID); err != nil || oldID != other.ID {
		t.Fatal("legacy link changed", oldID, err)
	}
}
