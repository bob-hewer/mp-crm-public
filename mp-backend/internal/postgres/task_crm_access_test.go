package postgres

import (
	"errors"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	"mpcrm/internal/iam"
)

func TestTaskCRMTreeAccess(t *testing.T) {
	ctx := t.Context()
	type values = map[string]any
	r, pool, admin := aclRecordFixture(t, pipelineFiles(`{"settings":{"tasksEnabled":true}}`))
	employee := discussionMember(t, r, admin, "planner@example.com")
	accounts := r.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Planner", []string{iam.RecordReadScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	create := func(object string, data values) records.Row {
		t.Helper()
		return fCreate(t, r, admin, object, data)
	}
	users := []any{values{"id": employee.SubjectID}, values{"id": api.SubjectID}}
	role := create("Role", values{"key": "planner", "name": "Planner", "users": users})
	crm := create("Role", values{"key": "sales", "name": "Sales"})
	create("Group", values{"name": "Team", "users": users, "roles": []any{values{"id": crm.ID}}})
	for _, object := range []string{"Task", "Deal"} {
		if err := r.publishACL(ctx, admin, object, records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
			t.Fatal(object, err)
		}
	}
	deal := create("Deal", values{"name": "Recording"})
	roots, err := r.TaskWorkspace(ctx, admin, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(roots.Items) != 1 {
		t.Fatal(roots, err)
	}
	root := roots.Items[0]
	child := create("Task", values{"name": "Mix", "parentTaskId": root.ID})
	const start = "2026-03-01T10:00:00Z"
	leaf := create("Task", values{"name": "Mastering", "parentTaskId": child.ID, "start": start})
	legacy := create("Task", values{"name": "Legacy"})
	if _, err := pool.Exec(ctx, "UPDATE "+objectTable("Task")+" SET "+attr("importedLocation")+"='crm',"+attr("importedLocationObject")+"='Deal' WHERE id=$1", legacy.ID); err != nil {
		t.Fatal(err)
	}
	importedChild := create("Task", values{"name": "Overdubs", "parentTaskId": legacy.ID})
	ordinary := create("Task", values{"name": "Invoice", "start": start, "relatedTasks": []any{values{"id": leaf.ID}}})
	if err := r.TaskContext(ctx, admin, ordinary.ID, ordinary.Version, records.Ref{Object: "Deal", ID: deal.ID}, false); err != nil {
		t.Fatal(err)
	}
	if err := r.SetFavorite(ctx, employee, records.Ref{Object: "Task", ID: leaf.ID}, true); err != nil {
		t.Fatal(err)
	}
	check := func(visible bool) {
		t.Helper()
		count, linked := 1, 0
		if visible {
			count, linked = 6, 1
		}
		for _, actor := range []iam.Principal{employee, api} {
			for _, id := range []string{root.ID, child.ID, leaf.ID, legacy.ID, importedChild.ID} {
				_, err := r.Get(ctx, actor, "Task", id)
				if visible && err != nil || !visible && !errors.Is(err, records.ErrNotFound) {
					t.Fatalf("CRM task %s, visible=%t: %v", id, visible, err)
				}
			}
			page, err := r.Query(ctx, actor, "Task", records.Query{IncludeTotal: true, Limit: 1})
			if err != nil || page.Total == nil || *page.Total != int64(count) || !visible && page.Items[0].ID != ordinary.ID {
				t.Fatal("paged tasks", page, err)
			}
			row, err := r.Get(ctx, actor, "Task", ordinary.ID)
			if err != nil || len(row.Values["relatedTasks"].([]any)) != linked {
				t.Fatal("related tasks", row, err)
			}
		}
		// The ordinary task stays in Inbox even when its reference is
		// invisible. Neither real nor imported CRM trees belong there.
		for _, group := range []string{"", "status", "assignee"} {
			inbox, err := r.TaskWorkspace(ctx, employee, tasks.Query{
				Scope: "inbox", GroupBy: group, Fields: []string{"status", "assignee"}, IncludeTotal: true, Limit: 1,
			})
			if err != nil || inbox.Total == nil || *inbox.Total != 1 || len(inbox.Items) != 1 || inbox.Items[0].ID != ordinary.ID {
				t.Fatal("inbox", group, visible, inbox, err)
			}
			if group != "" && (len(inbox.Columns) != 1 || inbox.Columns[0].Total != 1) {
				t.Fatal("inbox columns", group, inbox.Columns)
			}
		}
		links, err := r.TaskContexts(ctx, employee, ordinary.ID, 0)
		if err != nil || !links.Multiple || len(links.Items) != linked {
			t.Fatal("ordinary links", links, err)
		}
		page, err := r.TaskWorkspace(ctx, employee, tasks.Query{Scope: "all", From: start, To: "2026-03-02T10:00:00Z", IncludeTotal: true})
		if err != nil || page.Total == nil || *page.Total != int64(1+linked) {
			t.Fatal("calendar", page, err)
		}
		favorites, err := r.Favorites(ctx, employee, "", 10)
		if err != nil || len(favorites.Items) != linked {
			t.Fatal("favorites", favorites, err)
		}
		crmPage, err := r.TaskWorkspace(ctx, employee, tasks.Query{Scope: "crm", Object: "Deal", IncludeTotal: true})
		if visible && (err != nil || crmPage.Total == nil || *crmPage.Total != 5) || !visible && !errors.Is(err, records.ErrForbidden) {
			t.Fatal("CRM workspace", len(crmPage.Items), err)
		}
		search, err := r.Search(ctx, employee, records.Search{Search: "Mastering"})
		if err != nil || len(search.Items) != linked {
			t.Fatal("search", search, err)
		}
	}
	for _, enabled := range []bool{false, true, false} {
		policy := `{"planner":{"read":null},"sales":{"read":null}}`
		if enabled {
			policy = `{"planner":{"read":null},"sales":{"read":{}}}`
		}
		r.publishAdminPolicy(t, "crm", policy)
		check(enabled)
	}
	r.publishAdminPolicy(t, "crm", `{"planner":{"read":{}}}`)
	if err := r.publishACL(ctx, admin, "Deal", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "own"}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Get(ctx, employee, "Task", leaf.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("task of another user's deal", err)
	}
}

func TestTaskCRMAssignment(t *testing.T) {
	ctx := t.Context()
	type values = map[string]any
	r, _, admin := aclRecordFixture(t, pipelineFiles(`{"settings":{"tasksEnabled":true}}`))
	worker := discussionMember(t, r, admin, "worker@example.com")
	create := func(object string, data values) records.Row {
		t.Helper()
		return fCreate(t, r, admin, object, data)
	}
	users := []any{values{"id": worker.SubjectID}}
	role := create("Role", values{"key": "planner", "name": "Planner", "users": users})
	crm := create("Role", values{"key": "sales", "name": "Sales"})
	create("Group", values{"name": "Team", "users": users, "roles": []any{values{"id": crm.ID}}})
	for _, object := range []string{"Task", "Deal"} {
		grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}
		if object == "Task" {
			grants = append(grants, records.RoleGrant{RoleID: role.ID, Action: "read_feed", Scope: "all"})
		}
		if err := r.publishACL(ctx, admin, object, records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(object, err)
		}
	}
	r.publishAdminPolicy(t, "crm", `{"planner":{"read":null},"sales":{"read":null}}`)
	deal := create("Deal", values{"name": "Recording"})
	page, err := r.TaskWorkspace(ctx, admin, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	root := page.Items[0]
	child := create("Task", values{"name": "Mix", "parentTaskId": root.ID})
	branch := create("Task", values{"name": "Album"})
	nested := create("Task", values{"name": "Songs", "parentTaskId": branch.ID})
	ordinary := create("Task", values{"name": "Invoice", "parentTaskId": nested.ID})
	if err := r.TaskContext(ctx, admin, ordinary.ID, ordinary.Version, records.Ref{Object: "Deal", ID: deal.ID}, false); err != nil {
		t.Fatal(err)
	}
	change := func(row records.Row, data values) error {
		t.Helper()
		_, err := r.Update(ctx, admin, "Task", row.ID, records.Change{Version: row.Version, Values: data})
		return err
	}
	denied := func(err error) {
		t.Helper()
		var issue *records.FieldError
		if !errors.As(err, &issue) || issue.Code != "task_assignment" {
			t.Fatal("expected an assignment error", err)
		}
	}
	assign := values{"assigneeId": worker.SubjectID}
	if err := change(ordinary, assign); err != nil {
		t.Fatal("ordinary link must allow assignment", err)
	}
	denied(change(child, assign))
	_, err = r.Create(ctx, admin, "Task", records.Change{Values: values{"name": "Revision", "parentTaskId": child.ID, "assigneeId": worker.SubjectID}})
	denied(err)
	branch, err = r.Get(ctx, admin, "Task", branch.ID)
	if err != nil {
		t.Fatal(err)
	}
	move := values{"parentTaskId": child.ID}
	_, err = r.TaskPlan(ctx, admin, []tasks.Edit{{ID: branch.ID, Version: branch.Version, Values: move}}, true)
	denied(err)
	denied(change(branch, move))
	if after, err := r.Get(ctx, admin, "Task", branch.ID); err != nil || after.Values["parentTaskId"] != nil {
		t.Fatal("partial move", after, err)
	}
	r.publishAdminPolicy(t, "crm", `{"planner":{"read":null},"sales":{"read":{}}}`)
	if err := change(branch, move); err != nil {
		t.Fatal("inherited CRM access", err)
	}
	checkInbox := func(want int) {
		t.Helper()
		inbox, err := r.Notifications(ctx, worker, records.TaskAssignment, "", 10)
		if err != nil || len(inbox.Items) != want || int(inbox.Unread) != want {
			t.Fatal("assignment notifications", inbox, err)
		}
	}
	checkInbox(1)
	r.publishAdminPolicy(t, "crm", `{"planner":{"read":null},"sales":{"read":null}}`)
	checkInbox(0)
}

func TestTaskCRMAssigneeCandidates(t *testing.T) {
	ctx := t.Context()
	type values = map[string]any
	r, pool, admin := aclRecordFixture(t, pipelineFiles(`{"settings":{"tasksEnabled":true}}`))
	worker := discussionMember(t, r, admin, "planner@example.com")
	create := func(object string, data values) records.Row {
		t.Helper()
		return fCreate(t, r, admin, object, data)
	}
	role := create("Role", values{"key": "planner", "name": "Planner", "users": []any{values{"id": worker.SubjectID}}})
	for _, object := range []string{"Task", "Deal"} {
		if err := r.publishACL(ctx, admin, object, records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
			t.Fatal(object, err)
		}
	}
	r.publishAdminPolicy(t, "crm", `{"planner":{"read":null}}`)
	deal := create("Deal", values{"name": "Session"})
	page, err := r.TaskWorkspace(ctx, admin, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	root := page.Items[0]
	child := create("Task", values{"name": "Mix", "parentTaskId": root.ID})
	leaf := create("Task", values{"name": "Review", "parentTaskId": child.ID})
	ordinary := create("Task", values{"name": "Invoice"})
	if err := r.TaskContext(ctx, admin, ordinary.ID, ordinary.Version, records.Ref{Object: "Deal", ID: deal.ID}, false); err != nil {
		t.Fatal(err)
	}
	legacy := create("Task", values{"name": "Legacy"})
	if _, err := pool.Exec(ctx, "UPDATE "+objectTable("Task")+" SET "+attr("importedLocation")+"='crm',"+attr("importedLocationObject")+"='Deal' WHERE id=$1", legacy.ID); err != nil {
		t.Fatal(err)
	}
	check := func(id string, patch values, eligible bool) {
		t.Helper()
		source := &records.QuerySource{Object: "Task", ID: id, TaskPlacement: patch}
		if id == "" {
			source.ID, source.DraftRevision = records.NewID(), 1
			source.Draft = &records.DraftView{ID: source.ID, Values: values{"name": "Entry"}, Revision: 1}
		}
		expected := int64(1)
		if eligible {
			expected++
		}
		query := records.Query{CandidateField: "assignee", Source: source, IncludeTotal: true, Limit: 1}
		page, err := r.Query(ctx, admin, "User", query)
		if err != nil || page.Total == nil || *page.Total != expected || len(page.Items) != 1 ||
			!eligible && (page.Items[0].ID != admin.SubjectID || page.NextCursor != "") {
			t.Fatalf("eligible=%t source=%+v: %+v %v", eligible, source, page, err)
		}
		query.ID = worker.SubjectID
		page, err = r.Query(ctx, admin, "User", query)
		if err != nil || (len(page.Items) == 1) != eligible {
			t.Fatal("targeted candidate", page, err)
		}
	}
	check(root.ID, nil, false)
	check(leaf.ID, nil, false)
	check(legacy.ID, nil, false)
	check(ordinary.ID, nil, true)
	private := create("TaskList", values{"name": "Private", "private": true})
	check("", values{"listId": private.ID}, false)
	check(ordinary.ID, values{"parentTaskId": child.ID}, false)
	check(leaf.ID, values{"parentTaskId": nil}, true)
	check("", values{"parentTaskId": leaf.ID}, false)
	check("", values{"parentTaskId": legacy.ID}, false)
	check("", values{"taskContext": values{"object": "Deal", "id": deal.ID}}, false)
	r.publishAdminPolicy(t, "crm", `{"planner":{"read":{}}}`)
	check(leaf.ID, nil, true)
	if err := r.publishACL(ctx, admin, "Deal", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "own"}}}); err != nil {
		t.Fatal(err)
	}
	check(leaf.ID, nil, false)
	check(ordinary.ID, nil, true)
	for _, owner := range []string{"createdBy", "assignee"} {
		acl := records.ObjectACL{OwnerField: owner, Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "own"}}}
		if err := r.publishACL(ctx, admin, "Task", acl); err != nil {
			t.Fatal(err)
		}
		check(ordinary.ID, nil, owner == "assignee")
		check("", nil, owner == "assignee")
	}
}
