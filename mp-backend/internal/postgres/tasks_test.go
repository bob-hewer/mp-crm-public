package postgres

import (
	"errors"
	"reflect"
	"slices"
	"testing"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	"mpcrm/internal/iam"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

func TestTaskGraphChecksAllMutations(t *testing.T) {
	repo, _, p := recordFixture(t, nil)
	ctx := t.Context()
	schema, err := repo.RecordSchema(ctx, p, "Task")
	if err != nil || schema.Fields["assignee"].Relation == "" || schema.Fields["start"].Type != "datetime" {
		t.Fatal(schema, err)
	}
	if field := schema.Fields["checklist"]; field.Type != "checklist" || !field.Multiple || !field.Create || !field.Update {
		t.Fatal("factory task checklist", field)
	}
	a := fCreate(t, repo, p, "Task", map[string]any{"name": "Book hall", "start": "2026-03-01T10:00:00Z", "end": "2026-03-01T11:00:00Z"})
	if a.Values["status"] != "open" {
		t.Fatalf("default status %+v", a)
	}
	b := fCreate(t, repo, p, "Task", map[string]any{"name": "Deliver", "start": "2026-03-01T11:00:00Z", "end": "2026-03-01T12:00:00Z", "predecessors": []any{map[string]any{"id": a.ID}}})
	prior := a.Version
	a, err = repo.Get(ctx, p, "Task", a.ID)
	if err != nil || a.Version <= prior || a.Values["successors"] == nil {
		t.Fatal("missing inverse of predecessors", err, a)
	}
	for _, edit := range []map[string]any{
		{"end": "2026-03-01T11:30:00Z"},
		{"predecessors": []any{map[string]any{"id": b.ID}}},
		{"duration": 100},
		{"parentTaskId": a.ID},
	} {
		if _, err := repo.Update(ctx, p, "Task", a.ID, records.Change{Version: a.Version, Values: edit}); !errors.Is(err, records.ErrInvalid) {
			t.Fatalf("graph accepted %v: %v", edit, err)
		}
	}
	for _, attrs := range []map[string]any{
		{"start": "2026-03-01T11:10:00Z"},
		{"end": "2026-03-01T09:10:00Z"},
		{"deadline": "2026-03-01T09:10:00Z"},
	} {
		attrs["parentTaskId"] = a.ID
		attrs["name"] = "Out of bounds"
		if _, err := repo.Create(ctx, p, "Task", records.Change{Values: attrs}); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("unbounded single date", attrs, err)
		}
	}
	current, err := repo.Get(ctx, p, "Task", a.ID)
	if err != nil || current.Version != a.Version {
		t.Fatal(current, err)
	}
}

func TestTaskMixedPlanningCycles(t *testing.T) {
	r, _, p := recordFixture(t, nil)
	ctx := t.Context()
	create := func(name string, parent ...records.Row) records.Row {
		t.Helper()
		values := map[string]any{"name": name}
		if len(parent) > 0 {
			values["parentTaskId"] = parent[0].ID
		}
		return fCreate(t, r, p, "Task", values)
	}
	after := func(row records.Row) map[string]any {
		return map[string]any{"predecessors": []any{map[string]any{"id": row.ID}}}
	}
	// A prior graph edit can also have changed the task's inverse endpoint.
	refresh := func(row records.Row) records.Row {
		t.Helper()
		current, err := r.Get(ctx, p, "Task", row.ID)
		if err != nil {
			t.Fatal(err)
		}
		return current
	}
	edit := func(row records.Row, values map[string]any) records.Row {
		t.Helper()
		row = refresh(row)
		next, err := r.Update(ctx, p, "Task", row.ID, records.Change{Version: row.Version, Values: values})
		if err != nil {
			t.Fatalf("valid plan rejected: %v", err)
		}
		return next
	}
	reject := func(row records.Row, values map[string]any) {
		t.Helper()
		row = refresh(row)
		_, err := r.Update(ctx, p, "Task", row.ID, records.Change{Version: row.Version, Values: values})
		var issue *records.FieldError
		if !errors.As(err, &issue) || issue.Code != "task_cycle" {
			t.Fatalf("expected task_cycle for %v, got %v", values, err)
		}
		current, err := r.Get(ctx, p, "Task", row.ID)
		if err != nil || current.Version != row.Version {
			t.Fatalf("rejected plan changed task: %v, %v", current, err)
		}
	}

	// No schedule dates. A child already contributes to its parent's finish.
	parent := create("Parent")
	child := create("Child", parent)
	reject(child, after(parent))
	reject(parent, map[string]any{"parentTaskId": child.ID})
	// The same direction twice is legal, as are dependencies between siblings.
	parent = edit(parent, after(child))
	sibling := edit(create("Sibling", parent), after(child))
	reject(child, after(sibling))

	// Visit alternating edge kinds. Adding either the last explicit dependency
	// or the last parent link must close exactly the same scheduling cycle.
	other := create("Other")
	leaf := edit(create("Leaf"), after(parent))
	reject(leaf, map[string]any{"parentTaskId": parent.ID})
	edit(leaf, map[string]any{"parentTaskId": other.ID})
	reject(child, after(other))
	edit(other, after(sibling))

	a, b, c := create("A"), create("B"), create("C")
	// All three edges are new. No pair alone forms a cycle.
	first := after(c)
	first["parentTaskId"] = b.ID
	changes := []tasks.Edit{
		{ID: a.ID, Version: a.Version, Values: first},
		{ID: b.ID, Version: b.Version, Values: map[string]any{"parentTaskId": c.ID}},
	}
	for _, preview := range []bool{true, false} {
		_, err := r.TaskPlan(ctx, p, changes, preview)
		var issue *records.FieldError
		if !errors.As(err, &issue) || issue.Code != "task_cycle" {
			t.Fatalf("preview %v: unexpected cycle verdict %v", preview, err)
		}
	}
	delete(first, "predecessors")
	changes[1].Values = after(a)
	changes[1].Values["parentTaskId"] = c.ID
	if _, err := r.TaskPlan(ctx, p, changes, false); err != nil {
		t.Fatal("parallel valid links were rejected or previous command did not roll back", err)
	}
}

func TestTaskCompletionTriggersWorkflowOnce(t *testing.T) {
	f := workflowDB(t)
	f.publish("finish", `{"label":"Task completion","scope":"record","object":"Task","trigger":{"events":["task_completed"]},"start":"done","nodes":{"done":{"kind":"end"}}}`)
	a := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Book hall"})
	for _, status := range []string{"in_progress", "completed", "completed"} {
		var err error
		a, err = f.Update(t.Context(), f.admin, "Task", a.ID, records.Change{Version: a.Version, Values: map[string]any{"status": status}})
		if err != nil {
			t.Fatal(err)
		}
	}
	f.drain()
	var count int
	if err := f.pool.QueryRow(t.Context(), "SELECT count(*) FROM "+workflowRuns+" WHERE key='finish' AND status='completed'").Scan(&count); err != nil || count != 1 {
		t.Fatal(count, err)
	}
}

func TestPrivateTaskListOwnerUpgrade(t *testing.T) {
	ctx := t.Context()
	db := &Service{sessionPool: testmetadata.Database(t)}
	next, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defs := next.Definitions()
	for object, fields := range map[string][]string{
		"TaskList": {"owner", "sharingEnabled"}, "TaskFolder": {"owner", "lists"}, "Task": {"allDay", "priority", "relatedTasks", "checklist"},
	} {
		for _, field := range fields {
			delete(defs.Objects[object].Fields, field)
			delete(defs.Objects[object].Relations, field)
			delete(defs.Protection["objects/"+object].Fields, field)
		}
	}
	old, err := metadata.Compile(defs)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.PublishCatalog(ctx, old, true); err != nil {
		t.Fatal(err)
	}
	accounts := db.Accounts()
	if err := iam.NewRegistration(accounts).Register(ctx, "taskadmin", "test tasks upgrade", nil); err != nil {
		t.Fatal(err)
	}
	user, _, err := accounts.Credential(ctx, "taskadmin")
	if err != nil {
		t.Fatal(err)
	}
	admin := iam.Principal{SubjectID: user}
	r := newACLFixture(db, old, nil)
	folder := fCreate(t, r.RecordRepository, admin, "TaskFolder", map[string]any{"name": "Team"})
	// Create in descending UUID order to distinguish legacy ordering from appends.
	addList := func(id string, values map[string]any) records.Row {
		t.Helper()
		values["folderId"] = folder.ID
		row, err := r.Create(ctx, admin, "TaskList", records.Change{ID: id, Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	list := addList("5a87fb84-b568-4a01-85b0-000000000003", map[string]any{
		"name": "Private", "private": true, "members": []any{map[string]any{"id": user}},
	})
	shared := addList("5a87fb84-b568-4a01-85b0-000000000002", map[string]any{"name": "Shared"})
	board := fCreate(t, r.RecordRepository, admin, "TaskBoard", map[string]any{"name": "Review"})
	stage := fCreate(t, r.RecordRepository, admin, "TaskStage", map[string]any{"name": "Pending", "boardId": board.ID})
	blocker := fCreate(t, r.RecordRepository, admin, "Task", map[string]any{"name": "Prepare", "listId": list.ID})
	task := fCreate(t, r.RecordRepository, admin, "Task", map[string]any{
		"name": "Check", "listId": list.ID, "assigneeId": user, "boardId": board.ID, "stageId": stage.ID,
		"predecessors": []any{map[string]any{"id": blocker.ID}},
	})
	if err = db.PublishCatalog(ctx, next, false); err != nil {
		t.Fatal(err)
	}
	db.PrepareRecordModel(next)
	r = newACLFixture(db, next, nil)
	got, err := r.Get(ctx, admin, "TaskList", list.ID)
	if err != nil || got.Values["folderId"] != folder.ID || got.Values["ownerId"] != nil {
		t.Fatal(err, got.Values)
	}
	if got.Version != list.Version || got.Values["sharingEnabled"] != nil || !reflect.DeepEqual(got.Values["members"], list.Values["members"]) {
		t.Fatal("upgrade changed existing invitations", got.Values)
	}
	added := addList("5a87fb84-b568-4a01-85b0-000000000001", map[string]any{"name": "Added"})
	upgraded, err := r.Get(ctx, admin, "TaskFolder", folder.ID)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, member := range upgraded.Values["lists"].([]any) {
		ids = append(ids, member.(map[string]any)["id"].(string))
	}
	if !slices.Equal(ids, []string{shared.ID, list.ID, added.ID}) {
		t.Fatal("expected legacy lists by UUID, then new list", ids)
	}
	previous, err := r.Get(ctx, admin, "Task", task.ID)
	if err != nil || previous.Values["priority"] != nil || previous.Values["allDay"] != nil {
		t.Fatal(err, previous.Values)
	}
	if previous.Version != task.Version || previous.Values["listId"] != list.ID ||
		previous.Values["boardId"] != board.ID || previous.Values["stageId"] != stage.ID {
		t.Fatal("upgrade moved or rewrote an existing task", previous)
	}
	if links, ok := previous.Values["predecessors"].([]any); !ok || len(links) != 1 || links[0].(map[string]any)["id"] != blocker.ID {
		t.Fatal("upgrade lost a task dependency", previous.Values)
	}
	if links, ok := previous.Values["relatedTasks"].([]any); !ok || len(links) != 0 {
		t.Fatal("existing tasks must start with an empty independent relation", previous.Values)
	}
	if items, ok := previous.Values["checklist"].([]any); !ok || len(items) != 0 {
		t.Fatal("existing tasks must start with an empty checklist", previous.Values)
	}
	checklist := []any{map[string]any{"text": "Prepare", "checked": true}, map[string]any{"text": "Verify", "checked": false}}
	updated, err := r.Update(ctx, admin, "Task", task.ID, records.Change{Version: previous.Version, Values: map[string]any{
		"priority": "high", "allDay": true, "checklist": checklist,
	}})
	if err != nil || updated.Values["priority"] != "high" || updated.Values["allDay"] != true {
		t.Fatal(err, updated.Values)
	}
	persisted, err := r.Get(ctx, admin, "Task", task.ID)
	if err != nil || !reflect.DeepEqual(persisted.Values["checklist"], checklist) {
		t.Fatal("upgraded task checklist", persisted.Values["checklist"], err)
	}
	if _, err := r.Update(ctx, admin, "TaskList", list.ID, records.Change{Version: got.Version, Values: map[string]any{"ownerId": user}}); err == nil {
		t.Fatal("an ordinary write replaced a restored owner")
	}
}

func TestPrivateTaskListAppliesBeyondWorkspace(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := aclRecordFixture(t, nil)
	if _, err := (&Service{sessionPool: pool}).OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, p, "Client", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	reader := discussionMember(t, repo, p, "member@example.com")
	members := []any{map[string]any{"id": actor.SubjectID}, map[string]any{"id": reader.SubjectID}}
	role := fCreate(t, repo.RecordRepository, p, "Role", map[string]any{"key": "seller", "name": "Seller", "users": members})
	for _, obj := range []string{"Task", "TaskList"} {
		if err := repo.publishACL(ctx, p, obj, records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "all"}}}); err != nil {
			t.Fatal(err)
		}
	}
	list := fCreate(t, repo.RecordRepository, p, "TaskList", map[string]any{"name": "Secret list", "private": true})
	task := fCreate(t, repo.RecordRepository, p, "Task", map[string]any{"name": "Secret", "listId": list.ID})
	for obj, id := range map[string]string{"Task": task.ID, "TaskList": list.ID} {
		if _, err := repo.Get(ctx, actor, obj, id); !errors.Is(err, records.ErrNotFound) {
			t.Fatalf("%s exposed: %v", obj, err)
		}
		if _, err := repo.Update(ctx, actor, obj, id, records.Change{Version: 1, Values: map[string]any{"name": "changed"}}); err == nil {
			t.Fatal("private edit", obj)
		}
	}
	if _, err := repo.Update(ctx, p, "TaskList", list.ID, records.Change{Version: list.Version, Values: map[string]any{"members": members}}); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Get(ctx, actor, "Task", task.ID); err != nil {
		t.Fatal(err)
	}
	// Both principals can read the list and task. Only the browser searches
	// task titles, and the matching service-only list must stay out of results.
	search := records.Search{Search: "eCrE"}
	page, err := repo.Search(ctx, reader, search)
	if err != nil || len(page.Items) != 1 || page.Items[0].Object != "Task" ||
		page.Items[0].Row.ID != task.ID || !reflect.DeepEqual(page.Items[0].Row.Values, map[string]any{"name": "Secret"}) {
		t.Fatalf("expected a single task title for a list member: %+v, %v", page, err)
	}
	if page, err := repo.Search(ctx, actor, search); err != nil || len(page.Items) != 0 {
		t.Fatalf("public title search included a service object: %+v, %v", page, err)
	}
	sub := records.Subscription{Object: "Task", ID: task.ID}
	state, err := repo.LiveState(ctx, reader, sub, "", nil)
	if err != nil || !slices.Contains(state.Sources, "TaskList") {
		t.Fatalf("live task visibility sources %v: %v", state.Sources, err)
	}
	if _, err := repo.Update(ctx, p, "TaskList", list.ID, records.Change{Version: list.Version + 1, Values: map[string]any{"members": members[:1]}}); err != nil {
		t.Fatal(err)
	}
	if page, err := repo.Search(ctx, reader, search); err != nil || len(page.Items) != 0 {
		t.Fatalf("task still searchable after list removal: %+v, %v", page, err)
	}
	if _, err := repo.Get(ctx, reader, "Task", task.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatalf("old card link after list removal: %v", err)
	}
	sub.Sources, sub.After = state.Sources, &state.Cursor
	if _, err := repo.LiveState(ctx, reader, sub, "", nil); !errors.Is(err, records.ErrNotFound) {
		t.Fatalf("expected the task subscription to end on list removal: %v", err)
	}
	// Losing access to the list attribute must never create a successor
	// outside that list, even if the actor can still read and create tasks.
	if err := repo.publishACL(ctx, p, "Task", records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"list": metadata.AccessNone}},
		{RoleID: role.ID, Action: "create", Scope: "all"},
	}}); err != nil {
		t.Fatal(err)
	}
	source := fCreate(t, repo.RecordRepository, p, "Task", map[string]any{"name": "Recurring", "listId": list.ID, "repeat": "day", "deadline": "2028-01-01T10:00:00Z", "repeatZone": "UTC"})
	err = repo.runMutation(ctx, actor, "Task", func(tx *recordTx) error {
		return tx.repeatTask(records.Ref{Object: "Task", ID: source.ID}, time.Date(2028, 1, 2, 10, 0, 0, 0, time.UTC))
	})
	if !errors.Is(err, records.ErrForbidden) {
		t.Fatal("unreadable list on a repeat", err)
	}
}

func TestTaskChecksIncludeDependantsAndRestores(t *testing.T) {
	r, _, p := recordFixture(t, nil)
	ctx := t.Context()
	create := func(object string, values map[string]any) records.Row {
		t.Helper()
		return fCreate(t, r, p, object, values)
	}
	board := create("TaskBoard", map[string]any{"name": "Visits", "wipLimit": 2, "autoBooking": true})
	other := create("TaskBoard", map[string]any{"name": "Other"})
	list := create("TaskList", map[string]any{"name": "List"})
	typ := create("TaskType", map[string]any{"name": "Visit"})
	resource := create("PlanningResource", map[string]any{"name": "Room", "capacity": 1, "kind": "place", "timeZone": "UTC"})
	create("Task", map[string]any{"name": "Done", "boardId": board.ID, "listId": list.ID, "taskTypeId": typ.ID, "status": "completed"})
	active := func() records.Row {
		return create("Task", map[string]any{"name": "In progress", "boardId": board.ID, "status": "in_progress", "start": "2028-04-04T10:00:00Z", "end": "2028-04-04T11:00:00Z"})
	}
	first := active()
	active()
	for _, tc := range []struct {
		object string
		row    records.Row
		values map[string]any
		code   string
	}{
		{"TaskList", list, map[string]any{"boardId": other.ID}, "task_destination"},
		{"TaskType", typ, map[string]any{"boardId": other.ID}, "task_destination"},
		{"TaskType", typ, map[string]any{"requireOutcome": true}, "task_outcome"},
		{"TaskBoard", board, map[string]any{"requireOutcome": true}, "task_outcome"},
		{"TaskBoard", board, map[string]any{"wipLimit": 1}, "task_wip"},
	} {
		_, err := r.Update(ctx, p, tc.object, tc.row.ID, records.Change{Version: tc.row.Version, Values: tc.values})
		var fe *records.FieldError
		if !errors.As(err, &fe) || fe.Code != tc.code {
			t.Fatalf("%s %v: got %v, want %s", tc.object, tc.values, err, tc.code)
		}
	}
	if _, err := r.ChangeLink(ctx, p, "TaskBoard", board.ID, "resources", records.Ref{Object: "PlanningResource", ID: resource.ID}, true, board.Version); !errors.Is(err, records.ErrConflict) {
		t.Fatal("unreserved tasks", err)
	}
	if err := r.Delete(ctx, p, "Task", first.ID, first.Version); err != nil {
		t.Fatal(err)
	}
	active()
	if _, err := r.Restore(ctx, p, "Task", first.ID, first.Version+1); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("restored above WIP limit", err)
	}
}

func TestTaskTypeInUsePreservesTaskLinks(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	typ := fCreate(t, r, p, "TaskType", map[string]any{"name": "Review"})
	task := fCreate(t, r, p, "Task", map[string]any{"name": "Listen", "taskTypeId": typ.ID})
	updated, err := r.Update(ctx, p, "TaskType", typ.ID, records.Change{
		Version: typ.Version, Values: map[string]any{"name": "Check", "personMode": "booking", "requireOutcome": true},
	})
	if err != nil {
		t.Fatal(err)
	}
	caps, err := r.Capabilities(ctx, p, "TaskType", []string{typ.ID}, false)
	if err != nil || len(caps.Items) != 1 || slices.Contains(caps.Items[0].Actions, "delete") {
		t.Fatal("offered deletion for an assigned type", caps, err)
	}
	if _, err := r.PreviewLifecycle(ctx, p, "TaskType", typ.ID, "delete", updated.Version); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("expected an assigned type to fail preview", err)
	}
	if err := r.Delete(ctx, p, "TaskType", typ.ID, updated.Version); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("expected an assigned type to fail deletion", err)
	}
	current, err := r.Get(ctx, p, "Task", task.ID)
	if err != nil || current.Values["taskTypeId"] != typ.ID || current.Values["taskTypeName"] != "Check" {
		t.Fatal("lost task type", current, err)
	}
	if _, err := r.Update(ctx, p, "Task", task.ID, records.Change{Version: current.Version, Values: map[string]any{"taskTypeId": nil}}); err != nil {
		t.Fatal(err)
	}
	caps, err = r.Capabilities(ctx, p, "TaskType", []string{typ.ID}, false)
	if err != nil || len(caps.Items) != 1 || !slices.Contains(caps.Items[0].Actions, "delete") {
		t.Fatal("unused type should be removable", caps, err)
	}
	if err := r.Delete(ctx, p, "TaskType", typ.ID, updated.Version); err != nil {
		t.Fatal(err)
	}
}

func TestTaskBoardAssigneeCapacity(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	type values = map[string]any
	manager := discussionMember(t, r, admin, "board@example.com")
	role := fCreate(t, r, admin, "Role", values{"key": "manager", "name": "Manager", "users": []any{values{"id": manager.SubjectID}}})
	if err := r.publishACL(ctx, admin, "TaskBoard", records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all"},
		{RoleID: role.ID, Action: "update", Scope: "all"},
	}}); err != nil {
		t.Fatal(err)
	}
	board := fCreate(t, r, admin, "TaskBoard", values{"name": "Visits"})
	active := func(assignee any) records.Row {
		t.Helper()
		return fCreate(t, r, admin, "Task", values{"name": "Visit", "status": "in_progress", "assigneeId": assignee, "boardId": board.ID})
	}
	first := active(admin.SubjectID)
	second := active(admin.SubjectID)
	active(nil)
	active(nil)
	if _, err := r.Get(ctx, manager, "Task", first.ID); err == nil {
		t.Fatal("manager must not see the task")
	}
	full := func(err error) {
		t.Helper()
		var field *records.FieldError
		if !errors.As(err, &field) || field.Code != "task_wip" {
			t.Fatal("expected board capacity rejection", err)
		}
	}
	limit := records.Change{Version: board.Version, Values: values{"wipLimitPerAssignee": 1}}
	_, err := r.Update(ctx, manager, "TaskBoard", board.ID, limit)
	full(err)
	if err := r.Delete(ctx, admin, "Task", second.ID, second.Version); err != nil {
		t.Fatal(err)
	}
	saved, err := r.Update(ctx, manager, "TaskBoard", board.ID, limit)
	if err != nil {
		t.Fatal(err)
	}
	other := active(nil)
	assign := records.Change{Version: other.Version, Values: values{"assigneeId": admin.SubjectID}}
	_, err = r.Update(ctx, admin, "Task", other.ID, assign)
	full(err)
	_, err = r.Restore(ctx, admin, "Task", second.ID, second.Version+1)
	full(err)
	if _, err := r.Update(ctx, manager, "TaskBoard", board.ID, records.Change{
		Version: saved.Version, Values: values{"wipLimitPerAssignee": nil},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Update(ctx, admin, "Task", other.ID, assign); err != nil {
		t.Fatal(err)
	}
}
