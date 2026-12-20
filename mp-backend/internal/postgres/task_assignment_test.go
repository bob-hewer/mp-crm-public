package postgres

import (
	"errors"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestTaskAssignmentAccessRevocation(t *testing.T) {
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
	sales := create("Role", values{"key": "sales", "name": "Sales"})
	create("Group", values{"name": "Team", "users": users, "roles": []any{values{"id": sales.ID}}})
	for _, object := range []string{"Task", "Deal"} {
		if err := r.publishACL(ctx, admin, object, records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
			t.Fatal(object, err)
		}
	}
	deal := create("Deal", values{"name": "Recording"})
	page, err := r.TaskWorkspace(ctx, admin, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	child := create("Task", values{"name": "Mix", "parentTaskId": page.Items[0].ID, "assigneeId": worker.SubjectID})
	linked := create("Task", values{"name": "Invoice", "assigneeId": worker.SubjectID})
	if err := r.TaskContext(ctx, admin, linked.ID, linked.Version, records.Ref{Object: "Deal", ID: deal.ID}, false); err != nil {
		t.Fatal(err)
	}
	check := func(row records.Row, assigned bool) {
		t.Helper()
		current, err := r.Get(ctx, admin, "Task", row.ID)
		if err != nil || current.Values["name"] != row.Values["name"] || assigned && current.Values["assigneeId"] != worker.SubjectID ||
			!assigned && (current.Values["assigneeId"] != nil || current.Version <= row.Version) {
			t.Fatalf("%s assigned=%t: %+v %v", row.Values["name"], assigned, current, err)
		}
	}
	r.publishAdminPolicy(t, "crm", `{"planner":{"read":null},"sales":{"read":{}}}`)
	check(child, true)
	r.publishAdminPolicy(t, "crm", `{"planner":{"read":null},"sales":{"read":null}}`)
	check(child, false)
	check(linked, true)
	r.publishAdminPolicy(t, "tasks", `{"planner":{"read":null},"sales":{"read":null}}`)
	check(linked, false)
	if _, err := r.Get(ctx, admin, "User", worker.SubjectID); err != nil {
		t.Fatal("missing employee", err)
	}
	page, err = r.TaskWorkspace(ctx, admin, tasks.Query{Scope: "unassigned", IncludeTotal: true})
	if err != nil || page.Total == nil || *page.Total != 3 {
		t.Fatal("unassigned backlog", page, err)
	}
}

func TestTaskAssignmentMembershipRevocation(t *testing.T) {
	ctx := t.Context()
	type values = map[string]any
	r, _, admin := aclRecordFixture(t, nil)
	worker := discussionMember(t, r, admin, "worker@example.com")
	users := []any{values{"id": worker.SubjectID}}
	role := fCreate(t, r, admin, "Role", values{"key": "planner", "name": "Planner", "users": users})
	roleRef := records.Ref{Object: "Role", ID: role.ID}
	group := fCreate(t, r, admin, "Group", values{"name": "Team", "users": users, "roles": []any{values{"id": role.ID}}})
	grant := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}
	if err := r.publishACL(ctx, admin, "Task", grant); err != nil {
		t.Fatal(err)
	}
	list := fCreate(t, r, admin, "TaskList", values{"name": "Private", "private": true, "members": users})
	assign := func() records.Row {
		t.Helper()
		return fCreate(t, r, admin, "Task", values{"name": "Mix", "listId": list.ID, "assigneeId": worker.SubjectID})
	}
	check := func(task records.Row, want any) {
		t.Helper()
		row, err := r.Get(ctx, admin, "Task", task.ID)
		if err != nil || row.Values["assigneeId"] != want {
			t.Fatal("unexpected assignment", row.Values["assigneeId"], want, err)
		}
	}
	task := assign()
	read, err := r.Get(ctx, admin, "Role", role.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = r.ChangeLink(ctx, admin, "Role", role.ID, "users", records.Ref{Object: "User", ID: worker.SubjectID}, false, read.Version)
	if err != nil {
		t.Fatal(err)
	}
	check(task, worker.SubjectID)
	group, err = r.ChangeLink(ctx, admin, "Group", group.ID, "roles", roleRef, false, group.Version)
	if err != nil {
		t.Fatal(err)
	}
	check(task, nil)
	group, err = r.ChangeLink(ctx, admin, "Group", group.ID, "roles", roleRef, true, group.Version)
	if err != nil {
		t.Fatal(err)
	}
	task = assign()
	if err := r.publishACL(ctx, admin, "Task", records.ObjectACL{OwnerField: "createdBy", Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "own"}}}); err != nil {
		t.Fatal(err)
	}
	check(task, nil)
	if err := r.publishACL(ctx, admin, "Task", grant); err != nil {
		t.Fatal(err)
	}
	task = assign()
	if err := r.Delete(ctx, admin, "Group", group.ID, group.Version); err != nil {
		t.Fatal(err)
	}
	check(task, nil)
}

func TestTaskAssignmentRecordOwnershipRevocation(t *testing.T) {
	ctx := t.Context()
	type values = map[string]any
	r, _, admin := aclRecordFixture(t, pipelineFiles(`{"settings":{"tasksEnabled":true},"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`))
	worker := discussionMember(t, r, admin, "worker@example.com")
	role := fCreate(t, r, admin, "Role", values{"key": "planner", "name": "Planner", "users": []any{values{"id": worker.SubjectID}}})
	for _, object := range []string{"Task", "Deal"} {
		acl := records.ObjectACL{OwnerField: "assignee", Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "own"}}}
		if object == "Deal" {
			acl.OwnerField = "owner"
		}
		if err := r.publishACL(ctx, admin, object, acl); err != nil {
			t.Fatal(object, err)
		}
	}
	deal := fCreate(t, r, admin, "Deal", values{"name": "Session", "ownerId": worker.SubjectID})
	roots, err := r.TaskWorkspace(ctx, admin, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(roots.Items) != 1 {
		t.Fatal(roots, err)
	}
	child := fCreate(t, r, admin, "Task", values{"name": "Review", "parentTaskId": roots.Items[0].ID, "assigneeId": worker.SubjectID})
	if _, err := r.Update(ctx, admin, "Deal", deal.ID, records.Change{Version: deal.Version, Values: values{"ownerId": nil}}); err != nil {
		t.Fatal(err)
	}
	row, err := r.Get(ctx, admin, "Task", child.ID)
	if err != nil || row.Values["assigneeId"] != nil {
		t.Fatal("former owner still assigned", row.Values["assigneeId"], err)
	}
}

func TestTaskListAssignmentResolution(t *testing.T) {
	ctx := t.Context()
	type values = map[string]any
	r, _, admin := aclRecordFixture(t, nil)
	worker := discussionMember(t, r, admin, "worker@example.com")
	users := []any{values{"id": worker.SubjectID}}
	role := fCreate(t, r, admin, "Role", values{"key": "planner", "name": "Planner", "users": users})
	if err := r.publishACL(ctx, admin, "Task", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	list := fCreate(t, r, admin, "TaskList", values{"name": "Studio", "private": true, "members": users})
	assigned := func(name string) records.Row {
		t.Helper()
		return fCreate(t, r, admin, "Task", values{"name": name, "listId": list.ID, "assigneeId": worker.SubjectID})
	}
	first, second := assigned("Session"), assigned("Mastering")
	other := fCreate(t, r, admin, "Task", values{"name": "Invoice", "listId": list.ID, "assigneeId": admin.SubjectID})
	check := func(row records.Row, want any) {
		t.Helper()
		current, err := r.Get(ctx, admin, "Task", row.ID)
		if err != nil || current.Values["assigneeId"] != want {
			t.Fatal(row.Values["name"], current.Values["assigneeId"], err)
		}
	}
	change := records.Change{Version: list.Version, Values: values{"sharingEnabled": false}}
	preview := func(count int) string {
		t.Helper()
		_, err := r.Update(ctx, admin, "TaskList", list.ID, change)
		issues := records.ValidationIssues(err)
		if len(issues) != 1 || issues[0].Code != "task_list_assignments" || issues[0].Params["count"] != count {
			t.Fatalf("expected confirmation for %d assignments: %+v, %v", count, issues, err)
		}
		revision, _ := issues[0].Params["revision"].(string)
		if revision == "" {
			t.Fatal("missing revision")
		}
		return revision
	}
	submit := func(revision, target string) error {
		t.Helper()
		path := "/records/TaskList/" + list.ID
		body := fmt.Sprintf(`{"version":%d,"values":{"sharingEnabled":false},"assignmentResolution":{"revision":%q,"assigneeId":%s}}`, list.Version, revision, target)
		req := httptest.NewRequestWithContext(ctx, "PATCH", path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", records.NewID())
		route, _ := recordhttp.Match(path)
		h := recordhttp.Handler{Repository: r, Snapshot: r.snapshot}
		_, err := h.Execute(httptest.NewRecorder(), req, admin, route)
		return err
	}
	revision := preview(2)
	if _, err := r.Update(ctx, admin, "Task", first.ID, records.Change{Version: first.Version, Values: values{"name": "Revised"}}); err != nil {
		t.Fatal(err)
	}
	if issues := records.ValidationIssues(submit(revision, "null")); len(issues) != 1 || issues[0].Code != "task_list_assignments" {
		t.Fatal("a different revision with the same count needs confirmation", issues)
	}
	revision = preview(2)
	if issues := records.ValidationIssues(submit(revision, fmt.Sprintf("%q", worker.SubjectID))); len(issues) != 1 || issues[0].Code != "task_assignment" {
		t.Fatal("accepted the excluded user", issues)
	}
	if _, err := r.Get(ctx, worker, "Task", first.ID); err != nil {
		t.Fatal("preview revoked access", err)
	}
	check(first, worker.SubjectID)
	check(second, worker.SubjectID)
	check(other, admin.SubjectID)
	if err := submit(revision, "null"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Get(ctx, worker, "Task", first.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("worker retained access", err)
	}
	check(first, nil)
	check(second, nil)
	check(other, admin.SubjectID)
}

func TestTaskListReassignmentBeforeLeavingSharedList(t *testing.T) {
	ctx := t.Context()
	type values = map[string]any
	r, _, admin := aclRecordFixture(t, nil)
	worker := discussionMember(t, r, admin, "worker@example.com")
	users := []any{values{"id": worker.SubjectID}}
	role := fCreate(t, r, admin, "Role", values{"key": "planner", "name": "Planner", "users": users})
	for _, object := range []string{"Task", "User"} {
		if err := r.publishACL(ctx, admin, object, records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
			t.Fatal(object, err)
		}
	}
	list := fCreate(t, r, admin, "TaskList", values{"name": "Team"})
	task := fCreate(t, r, admin, "Task", values{"name": "Review", "listId": list.ID, "assigneeId": admin.SubjectID})
	change := records.Change{Version: list.Version, Values: values{"members": users}}
	_, err := r.Update(ctx, admin, "TaskList", list.ID, change)
	issues := records.ValidationIssues(err)
	if len(issues) != 1 || issues[0].Params["count"] != 1 {
		t.Fatal("expected a review before leaving", err)
	}
	change.AssignmentResolution = &records.AssignmentResolution{Revision: issues[0].Params["revision"].(string), AssigneeID: worker.SubjectID}
	response, err := r.Update(ctx, admin, "TaskList", list.ID, change)
	if err != nil || len(response.Values) != 0 {
		t.Fatal("self-exclusion", response, err)
	}
	if _, err := r.Get(ctx, admin, "Task", task.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("departing manager retained access", err)
	}
	current, err := r.Get(ctx, worker, "Task", task.ID)
	if err != nil || current.Values["assigneeId"] != worker.SubjectID || current.Version != task.Version+1 {
		t.Fatal("missing assignment", current, err)
	}
}
