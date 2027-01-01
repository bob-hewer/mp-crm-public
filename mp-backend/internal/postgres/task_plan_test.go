package postgres

import (
	"errors"
	"slices"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestTaskPlanAtomicPreviewAndWorkspace(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	note := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Context"})
	list := fCreate(t, f.RecordRepository, f.admin, "TaskList", map[string]any{"name": "Sprint"})
	first := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Plan", "assigneeId": f.admin.SubjectID, "start": "2026-03-01T10:00:00Z", "end": "2026-03-01T11:00:00Z"})
	second := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Part", "parentTaskId": first.ID, "start": "2026-03-01T10:00:00Z", "end": "2026-03-01T11:00:00Z"})
	inbox := tasks.Query{Scope: "inbox"}
	page, err := f.TaskWorkspace(ctx, f.admin, inbox)
	if err != nil || len(page.Items) != 2 || !slices.Equal(page.Unseen, []string{first.ID}) || page.Total != nil {
		t.Fatal(page, err)
	}
	idx := slices.IndexFunc(page.Items, func(row records.Row) bool { return row.ID == first.ID })
	if idx < 0 || page.Items[idx].Version <= first.Version {
		t.Fatal("adding a subtask must update the inverse collection")
	}
	first = page.Items[idx]
	snapshot := func() records.LiveSettings {
		t.Helper()
		state, err := f.LiveState(ctx, f.admin, records.Subscription{}, "", nil)
		if err != nil {
			t.Fatal(err)
		}
		return state.Settings
	}
	baseline := snapshot()
	if err := f.TaskSeen(ctx, f.admin, first.ID, first.Version); err != nil {
		t.Fatal(err)
	}
	if page, err = f.TaskWorkspace(ctx, f.admin, inbox); err != nil || len(page.Unseen) != 0 {
		t.Fatal(page, err)
	}
	seen := snapshot()
	if seen == baseline {
		t.Fatal("the assignee's other tabs missed the read receipt")
	}
	root := records.Ref{Object: "Note", ID: note.ID}
	if err = f.TaskContext(ctx, f.admin, first.ID, first.Version, root, false); err != nil {
		t.Fatal(err)
	}
	if snapshot() == seen {
		t.Fatal("the task card missed the new CRM link")
	}
	page, err = f.TaskWorkspace(ctx, f.admin, tasks.Query{Scope: "context", Object: "Note", ID: note.ID})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != first.ID {
		t.Fatal(page, err)
	}
	change := []tasks.Edit{
		{ID: first.ID, Version: first.Version, Values: map[string]any{"listId": list.ID, "start": "2026-03-01T10:30:00Z"}},
		{ID: second.ID, Version: second.Version, Values: map[string]any{"listId": list.ID, "start": "2026-03-01T10:30:00Z"}},
	}
	if _, err = f.TaskPlan(ctx, f.admin, change[:1], true); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
	if page, err = f.TaskPlan(ctx, f.admin, change, true); err != nil || len(page.Items) != 2 || page.Items[1].Values["listId"] != list.ID {
		t.Fatal(page, err)
	}
	if row, err := f.Get(ctx, f.admin, "Task", first.ID); err != nil || row.Version != first.Version {
		t.Fatal(row, err)
	}
	if page, err = f.TaskPlan(ctx, f.admin, change, false); err != nil || len(page.Items) != 2 {
		t.Fatal(page, err)
	}
	if _, err = f.TaskPlan(ctx, f.admin, change, false); !errors.Is(err, records.ErrConflict) {
		t.Fatal("stale plan", err)
	}
	if page, err = f.TaskWorkspace(ctx, f.admin, tasks.Query{Scope: "list", ID: list.ID}); err != nil || len(page.Items) != 2 {
		t.Fatal(page, err)
	}
}

func TestTaskCompletionTime(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	row := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Closed", "status": "completed"})
	when := row.Values["completedAt"]
	if when == nil {
		t.Fatal("missing initial completion time")
	}
	for _, field := range []string{"completedAt", "isCrmRoot"} {
		value := when
		if field == "isCrmRoot" {
			value = true
		}
		if _, err := f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version, Values: map[string]any{field: value}}); err == nil {
			t.Fatal("unexpected user write", field)
		}
	}
	var err error
	row, err = f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version, Values: map[string]any{"status": "completed", "name": "Still closed"}})
	if err != nil || row.Values["completedAt"] != when {
		t.Fatal("repeated status changed completion time", err, row.Values)
	}
	edits := []tasks.Edit{{ID: row.ID, Version: row.Version, Values: map[string]any{"status": "open"}}}
	page, err := f.TaskPlan(ctx, f.admin, edits, false)
	if err != nil || len(page.Items) != 1 || page.Items[0].Values["completedAt"] != nil {
		t.Fatal("reopened task", err, page)
	}
	row, err = f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: page.Items[0].Version, Values: map[string]any{"status": "completed"}})
	if err != nil || row.Values["completedAt"] == nil || row.Values["completedAt"] == when {
		t.Fatal("new completion", err, row.Values)
	}
	history, err := f.History(ctx, f.admin, records.Ref{Object: "Task", ID: row.ID}, records.HistoryQuery{Field: "completedAt", Action: "update"})
	if err != nil || len(history.Items) != 2 {
		t.Fatal("expected only the two actual transitions", err, history)
	}
}

func TestTaskWorkspaceCRMTree(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, pipelineFiles(scheduledDeal))
	deal := fCreate(t, r, p, "Deal", map[string]any{"name": "Session"})
	source := tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID}
	page, err := r.TaskWorkspace(ctx, p, source)
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	root := page.Items[0]
	child := fCreate(t, r, p, "Task", map[string]any{"name": "Mix", "parentTaskId": root.ID})
	leaf := fCreate(t, r, p, "Task", map[string]any{"name": "Export", "parentTaskId": child.ID})
	// Legacy imports can have both an explicit placement and the same link.
	if _, err := pool.Exec(ctx, "INSERT INTO "+taskContexts+" (task_id,context_id) VALUES ($1,$2)", child.ID, deal.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "UPDATE "+objectTable("Task")+" SET "+attr("importedLocation")+"='crm',"+attr("importedLocationObject")+"='Deal' WHERE id=$1", child.ID); err != nil {
		t.Fatal(err)
	}
	check := func(q tasks.Query, want ...string) {
		t.Helper()
		q.IncludeTotal, q.Limit = true, 1
		var got []string
		for {
			page, err := r.TaskWorkspace(ctx, p, q)
			if err != nil || page.Total == nil || *page.Total != int64(len(want)) {
				t.Fatal(q.Scope, page, err)
			}
			for _, row := range page.Items {
				got = append(got, row.ID)
			}
			if page.NextOffset == nil {
				break
			}
			q.Offset = *page.NextOffset
		}
		slices.Sort(got)
		slices.Sort(want)
		if !slices.Equal(got, want) {
			t.Fatal(q.Scope, got, want)
		}
	}
	crm := tasks.Query{Scope: "crm", Object: "Deal"}
	check(crm, root.ID, child.ID, leaf.ID)
	check(tasks.Query{Scope: "inbox"})
	check(tasks.Query{Scope: "card", Object: "Deal", ID: deal.ID}, child.ID, leaf.ID)
	check(tasks.Query{Scope: "subtree", ID: root.ID}, child.ID, leaf.ID)
	check(tasks.Query{Scope: "children", ID: root.ID}, child.ID)
	check(tasks.Query{Scope: "subtree", ID: child.ID}, leaf.ID)
	canDelete := func(id string) bool {
		t.Helper()
		rights, err := r.Capabilities(ctx, p, "Task", []string{id}, false)
		if err != nil || len(rights.Items) != 1 {
			t.Fatal(rights, err)
		}
		return slices.Contains(rights.Items[0].Actions, "delete")
	}
	if canDelete(root.ID) || !canDelete(leaf.ID) {
		t.Fatal("only the owned root is protected")
	}
	// Reproduce a CRM tombstone predating task cascades. The root and
	// its descendants are still active and must be removable as a unit.
	if _, err := pool.Exec(ctx, "UPDATE "+lifecycle+" SET deleted_at=now() WHERE id=$1", deal.ID); err != nil {
		t.Fatal(err)
	}
	check(crm)
	check(tasks.Query{Scope: "inbox"})
	if !canDelete(root.ID) {
		t.Fatal("an orphaned root must allow deletion")
	}
	current, err := r.Get(ctx, p, "Task", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.Delete(ctx, p, "Task", root.ID, current.Version); err != nil {
		t.Fatal(err)
	}
	if _, err := r.GetTrash(ctx, p, "Task", leaf.ID); err != nil {
		t.Fatal(err)
	}
}

func TestTaskWorkspaceScopesAndBoards(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := aclRecordFixture(t, nil)
	if _, err := (&Service{sessionPool: pool}).OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	create := func(object string, values map[string]any) records.Row {
		t.Helper()
		return fCreate(t, repo, p, object, values)
	}
	board := create("TaskBoard", map[string]any{"name": "Sprint board"})
	list := create("TaskList", map[string]any{
		"name": "Sprint", "icon": "list-check", "color": "#4090ff", "private": true, "bookingEnabled": true,
		"boardId": board.ID,
	})
	if list.Values["icon"] != "list-check" || list.Values["color"] != "#4090ff" || list.Values["private"] != true ||
		list.Values["bookingEnabled"] != true || list.Values["boardId"] != board.ID {
		t.Fatal("list settings missing", list.Values)
	}
	now := time.Now().UTC()
	active := create("Task", map[string]any{
		"name": "Today", "listId": list.ID, "assigneeId": p.SubjectID, "boardId": board.ID,
		"start": now.Add(-24 * time.Hour).Format(time.RFC3339), "end": now.Add(24 * time.Hour).Format(time.RFC3339),
	})
	expired := create("Task", map[string]any{"name": "Late", "end": "2018-01-02T10:00:00Z", "start": "2018-01-02T09:00:00Z"})
	done := create("Task", map[string]any{"name": "Done", "assigneeId": p.SubjectID, "status": "completed", "deadline": "2018-01-01T10:00:00Z"})
	check := func(q tasks.Query, ids ...string) {
		t.Helper()
		q.IncludeTotal = true
		page, err := repo.TaskWorkspace(ctx, p, q)
		if err != nil || len(page.Items) != len(ids) || page.Total == nil || *page.Total != int64(len(ids)) {
			t.Fatalf("scope %s returned %d tasks, expected %d: %v", q.Scope, len(page.Items), len(ids), err)
		}
		for _, row := range page.Items {
			if !slices.Contains(ids, row.ID) {
				t.Fatal("unexpected task", q.Scope, row.ID)
			}
		}
	}
	cancelled := create("Task", map[string]any{"name": "Skipped", "status": "cancelled"})
	check(tasks.Query{Scope: "unassigned"}, expired.ID)
	check(tasks.Query{Scope: "mine"}, active.ID, done.ID)
	check(tasks.Query{Scope: "inbox"}, expired.ID, done.ID, cancelled.ID)
	check(tasks.Query{Scope: "inbox", DeadlineWeek: true}, expired.ID, cancelled.ID)
	check(tasks.Query{Scope: "inbox", BoardID: board.ID})
	check(tasks.Query{Scope: "overdue"}, expired.ID)
	check(tasks.Query{Scope: "today", TimeZone: "Europe/Berlin"}, active.ID)
	check(tasks.Query{Scope: "week", WeekStart: "sunday"}, active.ID)
	check(tasks.Query{Scope: "mine", DeadlineWeek: true, WeekStart: "today"}, active.ID)
	check(tasks.Query{Scope: "today", DeadlineWeek: true, WeekStart: "sunday"}, active.ID)
	check(tasks.Query{Scope: "week", DeadlineWeek: true, WeekStart: "monday"}, active.ID)
	check(tasks.Query{Scope: "list", ID: list.ID, BoardID: board.ID}, active.ID)
	check(tasks.Query{Scope: "all", BoardID: "none", From: "2018-01-02T09:00:00Z", To: "2018-01-02T10:00:00Z"}, expired.ID)
	check(tasks.Query{Scope: "all", From: "2018-01-02T10:00:00Z", To: "2018-01-02T11:00:00Z"})
	projected, err := repo.TaskWorkspace(ctx, p, tasks.Query{Scope: "all", BoardID: board.ID, Fields: []string{"name", "board"}})
	if err != nil || len(projected.Items) != 1 || projected.Items[0].Values["boardId"] != board.ID ||
		projected.Items[0].Values["boardName"] != "Sprint board" || projected.Items[0].Values["start"] != nil {
		t.Fatal("unexpected board projection", projected, err)
	}
	related, err := repo.TaskWorkspace(ctx, p, tasks.Query{Scope: "all", BoardID: board.ID, Fields: []string{}, RelatedFields: []string{"list.name"}})
	if err != nil || len(related.Items) != 1 || related.Items[0].RelatedValues["list.name"] != "Sprint" ||
		len(related.Items[0].Values) != 0 || len(related.Items[0].RelationAccess) != 0 {
		t.Fatal("expected only the selected list name", related, err)
	}
	project, err := repo.Query(ctx, p, "Task", records.Query{ID: active.ID, Fields: []string{"name"}})
	if err != nil || len(project.Items) != 1 || len(project.Items[0].Values) != 1 || project.Items[0].Values["name"] != "Today" {
		t.Fatal("expected only the selected task's title", project, err)
	}
	reader := discussionMember(t, repo, p, "reader@example.com")
	role := create("Role", map[string]any{"name": "Reader", "key": "reader", "users": []any{map[string]any{"id": reader.SubjectID}}})
	for _, obj := range []string{"Task", "TaskList", "TaskBoard"} {
		if err := repo.publishACL(ctx, p, obj, records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
			t.Fatal(err)
		}
	}
	private, err := repo.TaskWorkspace(ctx, reader, tasks.Query{Scope: "all", BoardID: board.ID, Fields: []string{"name"},
		RelatedFields: []string{"list.name"}, IncludeTotal: true})
	if err != nil || private.Total == nil || *private.Total != 0 || len(private.Items) > 0 {
		t.Fatal("private task exposed in board selection", private, err)
	}
	direct, err := repo.Query(ctx, reader, "Task", records.Query{ID: active.ID, Fields: []string{"name"}})
	if err != nil || len(direct.Items) > 0 {
		t.Fatal("private task exposed by its ID", direct, err)
	}
	if err := repo.Delete(ctx, p, "TaskList", list.ID, list.Version); err == nil {
		t.Fatal("removed a list containing tasks")
	}
	check(tasks.Query{Scope: "list", ID: list.ID}, active.ID)
}

func TestTaskWorkspaceTotalRespectsScopeAndVisibility(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{"settings":{"titleField":"name"},"fields":{"name":{"type":"short_text"}}}`)},
	})
	if _, err := (&Service{sessionPool: pool}).OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	reader := discussionMember(t, repo, admin, "reader@example.com")
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Reader", "key": "reader", "users": []any{map[string]any{"id": reader.SubjectID}}})
	for _, object := range []string{"Task", "TaskList", "Note"} {
		policy := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}
		if err := repo.publishACL(ctx, admin, object, policy); err != nil {
			t.Fatal(err)
		}
	}
	note := fCreate(t, repo, admin, "Note", map[string]any{"name": "Context"})
	list := fCreate(t, repo, admin, "TaskList", map[string]any{"name": "Private", "private": true})
	hidden := fCreate(t, repo, admin, "Task", map[string]any{"name": "Hidden", "listId": list.ID, "position": 0})
	first := fCreate(t, repo, admin, "Task", map[string]any{"name": "First", "position": 1})
	second := fCreate(t, repo, admin, "Task", map[string]any{"name": "Second", "position": 2})
	child := fCreate(t, repo, admin, "Task", map[string]any{"name": "Child", "parentTaskId": first.ID})
	first, err := repo.Get(ctx, admin, "Task", first.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range []records.Row{hidden, first, second} {
		if err := repo.TaskContext(ctx, admin, row.ID, row.Version, records.Ref{Object: "Note", ID: note.ID}, false); err != nil {
			t.Fatal(err)
		}
	}
	q := tasks.Query{Scope: "context", Object: "Note", ID: note.ID, IncludeTotal: true, Limit: 1}
	page, err := repo.TaskWorkspace(ctx, admin, q)
	if err != nil || page.Total == nil || *page.Total != 3 {
		t.Fatal("administrator context", page, err)
	}
	for offset, want := range []string{first.ID, second.ID, ""} {
		q.Offset = offset
		page, err := repo.TaskWorkspace(ctx, reader, q)
		if err != nil || page.Total == nil || *page.Total != 2 {
			t.Fatal("reader context", offset, page, err)
		}
		if want == "" && len(page.Items) != 0 || want != "" && (len(page.Items) != 1 || page.Items[0].ID != want) {
			t.Fatal("unexpected page", offset, page.Items)
		}
		if offset == 0 && (page.NextOffset == nil || *page.NextOffset != 1) || offset > 0 && page.NextOffset != nil {
			t.Fatal("unexpected continuation", offset, page.NextOffset)
		}
	}
	for parent, want := range map[string]int64{first.ID: 1, child.ID: 0} {
		page, err := repo.TaskWorkspace(ctx, reader, tasks.Query{Scope: "children", ID: parent, IncludeTotal: true})
		if err != nil || page.Total == nil || *page.Total != want || int64(len(page.Items)) != want {
			t.Fatal("children", parent, page, err)
		}
	}
	schema, err := repo.RecordSchema(ctx, admin, "Task")
	if err != nil {
		t.Fatal(err)
	}
	template := tasks.LayoutKey("compact", "list:"+list.ID)
	for _, key := range []string{template, "detailInbox", tasks.LayoutKey("compact", "crm:Note")} {
		_, err := repo.PutLayout(ctx, admin, "Task", key, records.Layout{Revision: schema.Revision, Fields: []string{"name"}, Content: []byte(`[]`)})
		if err != nil {
			t.Fatal(err)
		}
	}
	if _, err := repo.EditorPage(ctx, reader, "Task", template, nil, ""); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("private list layout", err)
	}
	if _, err := repo.TaskContexts(ctx, reader, hidden.ID, 0); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("private task exposed", err)
	}
	links, err := repo.TaskContexts(ctx, admin, hidden.ID, 0)
	if err != nil || len(links.Items) != 1 || links.Items[0].ID != note.ID || !links.Multiple || !links.Items[0].Removable || !links.CanAttach || links.Templates["compact"] != template || links.Scope != "list:"+list.ID {
		t.Fatal("private list owner", links, err)
	}
	links, err = repo.TaskContexts(ctx, reader, first.ID, 0)
	if err != nil || len(links.Items) != 1 || links.Items[0].Title != "Context" || links.Items[0].Removable || links.CanAttach || !links.Multiple || len(links.Templates) != 1 || links.Templates["detail"] != "detailInbox" || links.Scope != "inbox" {
		t.Fatal("context read", links, err)
	}
	if err := repo.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"name": metadata.AccessNone}}}}); err != nil {
		t.Fatal(err)
	}
	links, err = repo.TaskContexts(ctx, reader, first.ID, 0)
	if err != nil || len(links.Items) != 1 || links.Items[0].Title != "" || links.Items[0].ID != note.ID {
		t.Fatal("hidden title", links, err)
	}
	if err := repo.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{}}); err != nil {
		t.Fatal(err)
	}
	links, err = repo.TaskContexts(ctx, reader, first.ID, 0)
	if err != nil || len(links.Items) != 0 || links.Templates["detail"] != "detailInbox" || len(links.Templates) != 1 || links.Scope != "inbox" {
		t.Fatal("hidden context", links, err)
	}
}

func TestTaskRootContextProtected(t *testing.T) {
	r, pool, admin := recordFixture(t, pipelineFiles(scheduledDeal))
	ctx := t.Context()
	deal := fCreate(t, r, admin, "Deal", map[string]any{"name": "Appointment"})
	task, err := r.TaskWorkspace(ctx, admin, tasks.Query{Scope: "context", Object: "Deal", ID: deal.ID})
	if err != nil || len(task.Items) != 1 {
		t.Fatal(task, err)
	}
	row := task.Items[0]
	links, err := r.TaskContexts(ctx, admin, row.ID, 0)
	if err != nil || len(links.Items) != 1 || links.Items[0].Removable {
		t.Fatal(links, err)
	}
	if err := r.TaskContext(ctx, admin, row.ID, row.Version, records.Ref{Object: "Deal", ID: deal.ID}, true); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("protected link detached", err)
	}
	// A transferred task can belong to a CRM workspace without a link to
	// any particular record. Its template remains the CRM template.
	other := fCreate(t, r, admin, "Task", map[string]any{"name": "Prepare"})
	_, err = pool.Exec(ctx, "UPDATE "+objectTable("Task")+" SET "+attr("importedLocation")+"='crm',"+attr("importedLocationObject")+"='Deal' WHERE id=$1", other.ID)
	if err != nil {
		t.Fatal(err)
	}
	schema, err := r.RecordSchema(ctx, admin, "Task")
	if err != nil {
		t.Fatal(err)
	}
	links, err = r.TaskContexts(ctx, admin, other.ID, 0)
	if err != nil || len(links.Items) != 0 || len(links.Templates) != 0 || links.Scope != "crm:Deal" {
		t.Fatal("missing explicit placement without template", links, err)
	}
	key := tasks.LayoutKey("compact", "crm:Deal")
	if _, err := r.PutLayout(ctx, admin, "Task", key, records.Layout{Revision: schema.Revision, Fields: []string{"name"}, Content: []byte(`[]`)}); err != nil {
		t.Fatal(err)
	}
	links, err = r.TaskContexts(ctx, admin, other.ID, 0)
	if err != nil || len(links.Items) != 0 || links.Templates["compact"] != key {
		t.Fatal("missing explicit placement", links, err)
	}
}

func TestTaskRecurrenceReminderAndRecovery(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	due := now.Add(-25 * time.Hour)
	catalog, err := f.SaveTagCatalog(ctx, f.admin, records.TagCatalog{Items: []records.TagOption{
		{Label: "Sales", Active: true}, {Label: "Urgent", Active: true}, {Label: "Temporary", Active: true},
	}})
	if err != nil || len(catalog.Items) != 3 {
		t.Fatal("expected three system tags", err)
	}
	tagField := f.snapshot().TagField("Task")
	selected := []any{catalog.Items[1].Key, catalog.Items[0].Key, catalog.Items[2].Key}
	note := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "A"})
	second := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "B"})
	archived := fCreate(t, f.RecordRepository, f.admin, "Note", map[string]any{"name": "Archived"})
	base := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Check", tagField: selected, "deadline": due.Format(time.RFC3339), "assigneeId": f.admin.SubjectID,
		"priority": "high", "allDay": true,
		"repeat": "day", "repeatZone": "UTC", "repeatUntil": now.Format(time.RFC3339), "reminderMinutes": 5,
		"reminderOffsets": []any{"15", "day:2099-03-02", "at:2099-03-02T11:00:00Z"}})
	catalog.Items = catalog.Items[:2]
	if _, err := f.SaveTagCatalog(ctx, f.admin, catalog); err != nil {
		t.Fatal(err)
	}
	err = f.RecordRepository.run(ctx, f.admin, func(tx *recordTx) error {
		projection, err := tx.read(records.Ref{Object: "Task", ID: base.ID})
		if err != nil {
			return err
		}
		offsets := projection.Values["reminderOffsets"]
		delete(projection.Values, "reminderOffsets")
		if _, err = tx.repeatTemplate(projection); !errors.Is(err, records.ErrForbidden) {
			t.Errorf("masked reminders must block recurrence, got %v", err)
		}
		projection.Values["reminderOffsets"] = offsets
		delete(projection.Values, tagField)
		if _, err = tx.repeatTemplate(projection); !errors.Is(err, records.ErrForbidden) {
			t.Errorf("a masked, nonempty system tag field must block recurrence, got %v", err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{note.ID, second.ID, archived.ID} {
		if err := f.TaskContext(ctx, f.admin, base.ID, base.Version, records.Ref{Object: "Note", ID: target}, false); err != nil {
			t.Fatal(err)
		}
		base, err = f.Get(ctx, f.admin, "Task", base.ID)
		if err != nil {
			t.Fatal(err)
		}
	}
	if err = f.Delete(ctx, f.admin, "Note", archived.ID, archived.Version); err != nil {
		t.Fatal(err)
	}
	restarted := (&Service{sessionPool: f.pool}).Records(f.snapshot)
	for range 8 {
		j, err := f.queue.Claim(ctx, []string{TaskJobKind}, time.Minute)
		if errors.Is(err, jobs.ErrEmpty) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		step, err := restarted.RunTaskJob(ctx, j)
		if err != nil || !step.Committed {
			t.Fatal(step, err)
		}
		if _, err := restarted.RunTaskJob(ctx, j); err == nil {
			t.Fatal("duplicate completion accepted")
		}
	}
	rows, err := f.List(ctx, f.admin, "Task", records.ListOptions{Limit: 10})
	if err != nil || len(rows) != 2 {
		t.Fatal(rows, err)
	}
	for _, row := range rows {
		if row.Values["priority"] != "high" || row.Values["allDay"] != true {
			t.Fatal("missing task attributes", row)
		}
		if row.ID != base.ID && row.Values["deadline"] != due.Add(24*time.Hour).Format(time.RFC3339) {
			t.Fatal(row)
		}
		if offsets, _ := row.Values["reminderOffsets"].([]any); row.ID != base.ID && !slices.Equal(offsets, []any{"15"}) {
			t.Fatal("only relative reminders carry forward", offsets)
		}
	}
	page, err := restarted.TaskWorkspace(ctx, f.admin, tasks.Query{Scope: "context", Object: "Note", ID: note.ID})
	if err != nil || len(page.Items) != 2 {
		t.Fatal("missing repeated context", err)
	}
	other, err := restarted.TaskWorkspace(ctx, f.admin, tasks.Query{Scope: "context", Object: "Note", ID: second.ID})
	if err != nil || len(other.Items) != 2 {
		t.Fatal("missing second repeated context", err)
	}
	for _, item := range page.Items {
		tags, _ := item.Values[tagField].([]any)
		expected := selected
		if item.ID != base.ID {
			expected = selected[:2]
			var total int
			if err := f.pool.QueryRow(ctx, "SELECT count(*) FROM "+taskContexts+" WHERE task_id=$1", item.ID).Scan(&total); err != nil || total != 2 {
				t.Fatal("only active CRM contexts should be copied", total, err)
			}
		}
		if !slices.Equal(tags, expected) {
			t.Fatal("did not preserve the selected tag keys in order", item.ID)
		}
	}
	var reminders int
	if err = f.pool.QueryRow(ctx, "SELECT count(*) FROM "+recordInbox+" WHERE category='task_reminder'").Scan(&reminders); err != nil || reminders != 4 {
		t.Fatal(reminders, err)
	}
}

func TestTaskRemindersCheckOffsets(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	row := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Call", "start": "2099-02-03T09:00:00Z", "reminderMinutes": 0})
	for _, values := range []map[string]any{
		{"reminderOffsets": []any{"0"}}, {"reminderOffsets": []any{"15", "15"}},
		{"reminderOffsets": []any{"-1"}}, {"reminderOffsets": []any{"525601"}},
		{"reminderOffsets": []any{"001"}}, {"reminderOffsets": []any{"10 "}},
		{"reminderOffsets": []any{"10.5"}}, {"reminderOffsets": []any{"+5"}},
		{"reminderOffsets": []any{"20"}, "reminderMinutes": nil},
		{"reminderOffsets": []any{"20"}, "start": nil},
	} {
		edit := tasks.Edit{ID: row.ID, Version: row.Version, Values: values}
		if _, err := f.TaskPlan(ctx, f.admin, []tasks.Edit{edit}, true); !errors.Is(err, records.ErrInvalid) {
			t.Fatalf("invalid preview accepted: %v, %v", values, err)
		}
	}
	if _, err := f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version,
		Values: map[string]any{"reminderOffsets": []any{"525600"}}}); err != nil {
		t.Fatal("valid reminder for an unassigned task", err)
	}
}

func TestTaskRemindersFieldAccess(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	user := discussionMember(t, repo, admin, "scheduler@example.com")
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Scheduler", "key": "scheduler", "users": []any{map[string]any{"id": user.SubjectID}},
	})
	limits := map[string]metadata.AccessLevel{"reminderOffsets": metadata.AccessOwn}
	if err := repo.publishACL(ctx, admin, "Task", records.ObjectACL{OwnerField: "assignee", Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all", FieldAccess: limits},
		{RoleID: role.ID, Action: "update", Scope: "all", FieldAccess: limits},
	}}); err != nil {
		t.Fatal(err)
	}
	row := fCreate(t, repo, admin, "Task", map[string]any{
		"name": "Call", "start": "2099-02-03T09:00:00Z", "reminderMinutes": 0, "reminderOffsets": []any{"15"},
	})
	view, err := repo.Get(ctx, user, "Task", row.ID)
	if err != nil || view.Values["reminderMinutes"] != int64(0) {
		t.Fatal(view, err)
	}
	if _, exposed := view.Values["reminderOffsets"]; exposed {
		t.Fatal("additional reminders must be hidden")
	}
	if _, err = repo.Update(ctx, user, "Task", row.ID, records.Change{Version: row.Version, Values: map[string]any{"reminderOffsets": []any{}}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("expected the field grant to block clearing hidden reminders", err)
	}
}

func TestTaskDigestFieldAccess(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	if _, err := repo.service.OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	user := discussionMember(t, repo, admin, "digest@example.com")
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Reader", "key": "reader", "users": []any{map[string]any{"id": user.SubjectID}},
	})
	grant := func(limits map[string]metadata.AccessLevel) {
		t.Helper()
		if err := repo.publishACL(ctx, admin, "Task", records.ObjectACL{OwnerField: "assignee", Grants: []records.RoleGrant{
			{RoleID: role.ID, Action: "read", Scope: "all", FieldAccess: limits},
		}}); err != nil {
			t.Fatal(err)
		}
	}
	grant(nil)
	today := time.Now().UTC().Truncate(24 * time.Hour)
	dated := fCreate(t, repo, admin, "Task", map[string]any{
		"name": "Dated", "assigneeId": user.SubjectID, "reminderOffsets": []any{"day:" + today.Format(time.DateOnly)},
	})
	due := fCreate(t, repo, admin, "Task", map[string]any{
		"name": "Due", "assigneeId": user.SubjectID, "deadline": today.Format(time.RFC3339),
	})
	check := func(want string, fields ...string) {
		t.Helper()
		limits := map[string]metadata.AccessLevel{}
		for _, name := range fields {
			limits[name] = metadata.AccessNone
		}
		grant(limits)
		page, err := repo.TaskWorkspace(ctx, user, tasks.Query{Scope: "digest"})
		if want == "" {
			if !errors.Is(err, records.ErrInvalid) {
				t.Fatalf("expected restricted scope for %v, got %v, %v", fields, page, err)
			}
			return
		}
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != want {
			t.Fatalf("hidden %v: got %v, %v", fields, page, err)
		}
		if _, exposed := page.Items[0].Values[fields[0]]; exposed {
			t.Fatal("returned hidden field", fields[0])
		}
	}
	check(dated.ID, "deadline")
	check(due.ID, "reminderOffsets")
	check("", "deadline", "reminderOffsets")
	check("", "status")
}

func TestTaskRemindersCheckpointsAndCancellation(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	start := time.Now().UTC().Truncate(time.Second).Add(30 * time.Minute)
	row := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{
		"name": "Call", "start": start.Format(time.RFC3339), "assigneeId": f.admin.SubjectID,
		"reminderMinutes": 0, "reminderOffsets": []any{"45", "60"},
	})
	check := func(delivered int, minutes int) {
		t.Helper()
		var due *time.Time
		var n int
		err := f.pool.QueryRow(ctx, "SELECT reminder_at,(SELECT count(*) FROM "+recordInbox+" WHERE record_id=$1 AND category='task_reminder') FROM "+taskState+" WHERE id=$1", row.ID).Scan(&due, &n)
		if err != nil || n != delivered || (due == nil) != (minutes < 0) || due != nil && !due.Equal(start.Add(-time.Duration(minutes)*time.Minute)) {
			t.Fatalf("got %d notifications and next %v, expected %d and offset %d: %v", n, due, delivered, minutes, err)
		}
	}
	update := func(values map[string]any) {
		t.Helper()
		var err error
		row, err = f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version, Values: values})
		if err != nil {
			t.Fatal(err)
		}
	}
	run := func(done bool) {
		t.Helper()
		job, err := f.queue.Claim(ctx, []string{TaskJobKind}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if step, err := f.RunTaskJob(ctx, job); err != nil || !step.Committed || step.Done != done {
			t.Fatal(step, err)
		}
		if _, err = f.RunTaskJob(ctx, job); !errors.Is(err, jobs.ErrLeaseLost) {
			t.Fatal("repeated step", err)
		}
	}
	check(0, 60)
	run(false)
	check(1, 45)
	// Rearranging the rows must not deliver 60 again or lose the overdue 45.
	update(map[string]any{"reminderMinutes": 60, "reminderOffsets": []any{"0", "45"}})
	check(1, 45)
	run(true) // stale generation
	check(1, 45)
	run(false)
	check(2, 0)
	update(map[string]any{"reminderOffsets": []any{"45"}})
	check(2, -1)
	start = start.Add(-time.Hour)
	update(map[string]any{"start": start.Format(time.RFC3339)})
	check(2, 60)
	update(map[string]any{"reminderMinutes": nil, "reminderOffsets": []any{}})
	run(true)
	check(2, -1)
}

func TestTaskRecurrenceKeepsCRMTreeProtected(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := recordFixture(t, pipelineFiles(scheduledDeal))
	deal := fCreate(t, r, admin, "Deal", map[string]any{"name": "Session"})
	other := fCreate(t, r, admin, "Deal", map[string]any{"name": "Extra link"})
	page, err := r.TaskWorkspace(ctx, admin, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	root := page.Items[0]
	child := fCreate(t, r, admin, "Task", map[string]any{"name": "Mix", "parentTaskId": root.ID})
	imported := fCreate(t, r, admin, "Task", map[string]any{"name": "Imported"})
	// Historical data can contain additional links alongside a protected
	// CRM placement. They must not be revived in the next occurrence.
	if _, err := pool.Exec(ctx, "UPDATE "+objectTable("Task")+" SET "+attr("importedLocation")+"='crm',"+
		attr("importedLocationObject")+"='Deal' WHERE id=$1", imported.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "INSERT INTO "+taskContexts+" (task_id,context_id) VALUES ($1,$5),($2,$5),($3,$4),($3,$5)",
		root.ID, child.ID, imported.ID, deal.ID, other.ID); err != nil {
		t.Fatal(err)
	}
	for _, current := range []records.Row{root, child, imported} {
		values := map[string]any{"name": "Repeated"}
		if current.ID == child.ID {
			values["parentTaskId"] = root.ID
		}
		next := fCreate(t, r, admin, "Task", values)
		if err := r.runMutation(ctx, admin, "Task", func(tx *recordTx) error {
			if err := tx.readableTarget(records.Ref{Object: "Task", ID: current.ID}); err != nil {
				return err
			}
			return tx.copyTaskContexts(current.ID, next.ID)
		}); err != nil {
			t.Fatal(err)
		}
		links, err := r.TaskContexts(ctx, admin, next.ID, 0)
		if err != nil || len(links.Items) != 1 {
			t.Fatal(links, err)
		}
		if current.ID != imported.ID && links.Items[0].ID != deal.ID {
			t.Fatal("wrong CRM record", links)
		}
		if current.ID == child.ID {
			var direct bool
			if err := pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+taskContexts+" WHERE task_id=$1)", next.ID).Scan(&direct); err != nil || direct {
				t.Fatal("a repeated child must inherit its context only through the parent", err)
			}
		} else if !links.Multiple || !links.Items[0].Removable {
			t.Fatal("repeating a CRM task must not clone ownership", links)
		}
	}
}

func TestTaskDeadlinePlanPreservesScheduleAndBooking(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	room := fCreate(t, f.RecordRepository, f.admin, "PlanningResource", map[string]any{
		"name": "Room", "capacity": 1, "kind": "place", "timeZone": "UTC",
	})
	board := fCreate(t, f.RecordRepository, f.admin, "TaskBoard", map[string]any{
		"name": "Studio", "resources": []any{map[string]any{"id": room.ID}},
	})
	task := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{
		"name": "Mix", "boardId": board.ID, "deadline": "2026-03-06T17:00:00Z",
	})
	cmd := reservationFixture(room)
	cmd.TaskID, cmd.TaskVersion = task.ID, task.Version
	cmd.End = cmd.End.AddDate(0, 0, 2)
	booking, err := f.Reserve(ctx, f.admin, cmd)
	if err != nil {
		t.Fatal(err)
	}
	current, err := f.Get(ctx, f.admin, "Task", task.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, deadline := range []any{"2026-03-07T17:00:00Z", nil, "2026-03-06T23:59:00Z"} {
		edit := []tasks.Edit{{ID: task.ID, Version: current.Version, Values: map[string]any{"deadline": deadline}}}
		if _, err := f.TaskPlan(ctx, f.admin, edit, true); err != nil {
			t.Fatal("preview", err)
		}
		if _, err := f.TaskPlan(ctx, f.admin, edit, false); err != nil {
			t.Fatal("apply", err)
		}
		current, err = f.Get(ctx, f.admin, "Task", task.ID)
		if err != nil || current.Values["deadline"] != deadline || current.Values["boardId"] != board.ID ||
			current.Values["start"] != cmd.Start.Format(time.RFC3339) || current.Values["end"] != cmd.End.Format(time.RFC3339) {
			t.Fatal("unexpected task after moving deadline", current, err)
		}
		links, err := f.TaskAssignments(ctx, f.admin, task.ID)
		if err != nil || len(links.Items) != 1 || links.Items[0].ID != booking.ID || links.Items[0].Version != booking.Version {
			t.Fatal("booking changed", links, err)
		}
	}
}

func TestTaskRecurrenceWithRequiredResource(t *testing.T) {
	for _, scenario := range []string{"free", "occupied", "closed", "optional", "released"} {
		t.Run(scenario, func(t *testing.T) {
			f := workflowDB(t)
			ctx := t.Context()
			room := fCreate(t, f.RecordRepository, f.admin, "PlanningResource", map[string]any{"name": "Room", "capacity": 2, "kind": "place", "timeZone": "UTC"})
			mic := fCreate(t, f.RecordRepository, f.admin, "PlanningResource", map[string]any{"name": "Mic", "capacity": 1, "kind": "equipment", "timeZone": "UTC"})
			boardValues := map[string]any{"name": "Visits", "resources": []any{map[string]any{"id": room.ID}, map[string]any{"id": mic.ID}}, "autoBooking": scenario != "optional"}
			board := fCreate(t, f.RecordRepository, f.admin, "TaskBoard", boardValues)
			cmd := reservationFixture(room)
			cmd.Allocations[0].Quantity = 2
			cmd.Allocations = append(cmd.Allocations, reservationFixture(mic).Allocations...)
			period := planning.Interval{Start: cmd.Start.Add(24 * time.Hour), End: cmd.End.Add(24 * time.Hour)}
			task := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{
				"name": "Private visit", "boardId": board.ID, "deadline": cmd.End.Format(time.RFC3339),
				"repeat": "day", "repeatZone": "UTC", "repeatUntil": period.Start.Format(time.RFC3339),
			})
			cmd.TaskID, cmd.TaskVersion = task.ID, task.Version
			original, err := f.Reserve(ctx, f.admin, cmd)
			if err != nil {
				t.Fatal(err)
			}
			switch scenario {
			case "released":
				current, err := f.Get(ctx, f.admin, "Task", task.ID)
				if err != nil {
					t.Fatal(err)
				}
				closed, err := f.Update(ctx, f.admin, "Task", task.ID, records.Change{Version: current.Version, Values: map[string]any{"status": "completed"}})
				if err != nil {
					t.Fatal(err)
				}
				if err = f.Release(ctx, f.admin, planning.Release{ID: original.ID, Version: original.Version, TaskVersion: closed.Version}); err != nil {
					t.Fatal(err)
				}
			case "occupied":
				// One seat is free, but the original reservation requires two.
				competing := reservationFixture(room)
				competing.Interval = period
				if _, err := f.Reserve(ctx, f.admin, competing); err != nil {
					t.Fatal(err)
				}
			case "closed":
				// Only Monday is open. The next occurrence is on Tuesday.
				fCreate(t, f.RecordRepository, f.admin, "ResourceWorkingHours", map[string]any{"name": "Monday", "resourceId": room.ID, "weekday": 1, "startMinute": 540, "endMinute": 780})
				current, err := f.Get(ctx, f.admin, "Task", task.ID)
				if err != nil {
					t.Fatal(err)
				}
				if _, err = f.Update(ctx, f.admin, "Task", task.ID, records.Change{Version: current.Version, Values: map[string]any{"deadline": nil}}); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := f.pool.Exec(ctx, "UPDATE mpcrm_jobs.jobs SET due=now() WHERE kind=$1 AND state='queued'", TaskJobKind); err != nil {
				t.Fatal(err)
			}
			for range 3 {
				job, err := f.queue.Claim(ctx, []string{TaskJobKind}, time.Minute)
				if errors.Is(err, jobs.ErrEmpty) {
					break
				}
				if err != nil {
					t.Fatal(err)
				}
				if step, err := f.RunTaskJob(ctx, job); err != nil || !step.Committed {
					t.Fatal(step, err)
				}
				if _, err = f.RunTaskJob(ctx, job); !errors.Is(err, jobs.ErrLeaseLost) {
					t.Fatal("timer replay", err)
				}
			}
			rows, err := f.List(ctx, f.admin, "Task", records.ListOptions{Limit: 10})
			if err != nil || len(rows) != 2 {
				t.Fatal(rows, err)
			}
			next := rows[0]
			if next.ID == task.ID {
				next = rows[1]
			}
			if next.Values["boardId"] != board.ID || next.Values["repeat"] != "day" || next.Values["status"] != "open" {
				t.Fatal(next)
			}
			bookings, err := f.TaskAssignments(ctx, f.admin, next.ID)
			if err != nil {
				t.Fatal(err)
			}
			calendar, err := f.ResourceCalendar(ctx, f.admin, planning.Calendar{Interval: period, ResourceIDs: []string{room.ID}})
			if err != nil {
				t.Fatal(err)
			}
			equipment, err := f.ResourceCalendar(ctx, f.admin, planning.Calendar{Interval: period, ResourceIDs: []string{mic.ID}})
			if err != nil || len(equipment.Items) != len(bookings.Items) || len(equipment.Items) == 1 && equipment.Items[0].Values["bookingId"] != bookings.Items[0].ID {
				t.Fatal("partial equipment reservation", equipment, err)
			}
			if scenario == "occupied" || scenario == "closed" {
				if len(bookings.Items) != 0 || next.Values["start"] != period.Start.Format(time.RFC3339) ||
					next.Values["end"] != period.End.Format(time.RFC3339) || next.Values["duration"] != int64(3600) {
					t.Fatal(next, bookings)
				}
				backlog, err := f.ResourceBacklog(ctx, f.admin, planning.Backlog{})
				if err != nil || len(backlog.Items) != 1 || backlog.Items[0].ID != next.ID {
					t.Fatal(backlog, err)
				}
				if scenario == "occupied" {
					if next.Values["deadline"] != period.End.Format(time.RFC3339) || len(calendar.Items) != 1 || calendar.Items[0].Values["quantity"] != int64(1) {
						t.Fatal(next, calendar)
					}
				} else {
					if next.Values["deadline"] != nil || len(calendar.Items) != 0 {
						t.Fatal(next, calendar)
					}
					// The requested interval remains editable even without a deadline.
					cmd.TaskID, cmd.TaskVersion = next.ID, next.Version
					cmd.Start, cmd.End = cmd.Start.AddDate(0, 0, 7), cmd.End.AddDate(0, 0, 7)
					if _, err = f.Reserve(ctx, f.admin, cmd); err != nil {
						t.Fatal(err)
					}
				}
				return
			}
			if next.Values["start"] != period.Start.Format(time.RFC3339) || next.Values["end"] != period.End.Format(time.RFC3339) {
				t.Fatal(next)
			}
			if scenario == "optional" {
				if len(bookings.Items) != 0 || len(calendar.Items) != 0 {
					t.Fatal(bookings, calendar)
				}
				return
			}
			name, quantity := cmd.Name, int64(2)
			if scenario == "released" {
				name, quantity = "Visits", 1
			}
			if len(bookings.Items) != 1 || bookings.Items[0].Values["name"] != name || len(calendar.Items) != 1 || calendar.Items[0].Values["bookingId"] != bookings.Items[0].ID || calendar.Items[0].Values["quantity"] != quantity {
				t.Fatal(bookings, calendar)
			}
		})
	}
}

func TestTaskBoardCompletionAndCapacity(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	board := fCreate(t, f.RecordRepository, f.admin, "TaskBoard", map[string]any{"name": "Delivery", "wipLimit": 1, "requireOutcome": true})
	first := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Prepare", "boardId": board.ID})
	second := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Inspect", "boardId": board.ID})
	type result struct {
		row records.Row
		err error
	}
	attempts := make(chan result, 2)
	for _, task := range []records.Row{first, second} {
		go func() {
			item, err := f.Update(ctx, f.admin, "Task", task.ID, records.Change{Version: task.Version, Values: map[string]any{"status": "in_progress"}})
			attempts <- result{item, err}
		}()
	}
	a, b := <-attempts, <-attempts
	if a.err != nil {
		a, b = b, a
	}
	if a.err != nil || !errors.Is(b.err, records.ErrInvalid) {
		t.Fatal(a, b)
	}
	if _, err := f.Update(ctx, f.admin, "Task", a.row.ID, records.Change{Version: a.row.Version, Values: map[string]any{"status": "completed"}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("missing outcome", err)
	}
	if _, err := f.Update(ctx, f.admin, "Task", a.row.ID, records.Change{Version: a.row.Version, Values: map[string]any{"status": "completed", "outcome": "Delivered"}}); err != nil {
		t.Fatal(err)
	}
}

func TestTaskAfterCompletionAndObsoleteJobs(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	due := time.Now().UTC().Truncate(time.Second).Add(-48 * time.Hour)
	row := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Report", "deadline": due.Format(time.RFC3339), "repeat": "day", "repeatZone": "UTC"})
	row, err := f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version, Values: map[string]any{"afterCompletion": true}})
	if err != nil {
		t.Fatal(err)
	}
	job, err := f.queue.Claim(ctx, []string{TaskJobKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.RunTaskJob(ctx, job); err != nil {
		t.Fatal(err)
	}
	if rows, err := f.List(ctx, f.admin, "Task", records.ListOptions{Limit: 10}); err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	if row, err = f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version, Values: map[string]any{"status": "completed"}}); err != nil {
		t.Fatal(err)
	}
	var next time.Time
	if err = f.pool.QueryRow(ctx, "SELECT next_at FROM "+taskState+" WHERE id=$1", row.ID).Scan(&next); err != nil || next.Before(due.Add(72*time.Hour)) {
		t.Fatal(next, err)
	}
	if _, err = f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version, Values: map[string]any{"reminderMinutes": 15}}); err != nil {
		t.Fatal(err)
	}
	var same time.Time
	if err = f.pool.QueryRow(ctx, "SELECT next_at FROM "+taskState+" WHERE id=$1", row.ID).Scan(&same); err != nil || !same.Equal(next) {
		t.Fatal("completion anchor changed", same, next, err)
	}
}

func TestTaskPreviewRejectsInvalidRecurrence(t *testing.T) {
	f := workflowDB(t)
	row := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{"name": "Review", "deadline": "2028-04-04T11:00:00Z"})
	edit := tasks.Edit{ID: row.ID, Version: row.Version, Values: map[string]any{"repeat": "day", "repeatZone": "Invalid/Zone"}}
	if _, err := f.TaskPlan(t.Context(), f.admin, []tasks.Edit{edit}, true); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("invalid preview", err)
	}
}

func TestTaskWorkspaceUnassignedChecksFieldScopeBeforeCounting(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	reader := discussionMember(t, repo, admin, "reader@example.com")
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Reader", "key": "reader", "users": []any{map[string]any{"id": reader.SubjectID}},
	})
	if err := repo.publishACL(ctx, admin, "Task", records.ObjectACL{OwnerField: "assignee", Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{
			"assignee": metadata.AccessOwn, "deadline": metadata.AccessOwn,
		}},
		{RoleID: role.ID, Action: "create", Scope: "all"},
	}}); err != nil {
		t.Fatal(err)
	}
	hidden := fCreate(t, repo, admin, "Task", map[string]any{
		"name": "Hidden assignment", "position": 1, "deadline": time.Now().Add(25 * time.Hour).UTC().Format(time.RFC3339),
	})
	own := fCreate(t, repo, reader, "Task", map[string]any{"name": "Ready", "position": 2, "status": "in_progress"})
	page, err := repo.TaskWorkspace(ctx, reader, tasks.Query{Scope: "all", Fields: []string{"assignee"}})
	if err != nil || len(page.Items) != 2 {
		t.Fatal(page, err)
	}
	if _, exposed := page.Items[0].Values["assigneeId"]; exposed {
		t.Fatal("withheld assignee returned as an empty value")
	}
	if id, visible := page.Items[1].Values["assigneeId"]; !visible || id != nil {
		t.Fatal("missing explicit null for a readable unassigned task", page.Items[1])
	}
	page, err = repo.TaskWorkspace(ctx, reader, tasks.Query{Scope: "unassigned", Fields: []string{"name"}, Limit: 1, IncludeTotal: true})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != own.ID || page.Total == nil || *page.Total != 1 || page.NextOffset != nil {
		t.Fatal("the backlog must respect field access even without projecting the assignee", page, err)
	}
	tomorrow := time.Now().Add(24 * time.Hour).UTC()
	due := fCreate(t, repo, reader, "Task", map[string]any{
		"name": "Due tomorrow", "deadline": tomorrow.Format(time.RFC3339), "position": 3,
	})
	page, err = repo.TaskWorkspace(ctx, reader, tasks.Query{
		Scope: "all", DeadlineWeek: true, WeekStart: "today", Fields: []string{"deadline"}, IncludeTotal: true,
	})
	if err != nil || len(page.Items) != 2 || page.Total == nil || *page.Total != 2 ||
		page.Items[0].ID != own.ID || page.Items[1].ID != due.ID {
		t.Fatal("a hidden deadline must not count toward the week or the backlog", page, err)
	}
	if value, visible := page.Items[0].Values["deadline"]; !visible || value != nil {
		t.Fatal("missing explicit null for a readable empty deadline", page.Items[0])
	}
	page, err = repo.TaskWorkspace(ctx, reader, tasks.Query{
		Scope: "all", GroupBy: "status", Column: "open", Fields: []string{"status"}, Limit: 1,
		Measure: &presentation.Measure{Op: "count", Field: "deadline"},
	})
	if err != nil || len(page.Columns) != 1 || page.Columns[0].Total != 2 || page.Columns[0].Aggregate != int64(1) {
		t.Fatal("count tasks across pages but exclude the hidden deadline from the measure", page, err)
	}
	page, err = repo.TaskWorkspace(ctx, reader, tasks.Query{Scope: "all", GroupBy: "assignee", Fields: []string{"name"}, Limit: 1})
	if err != nil || len(page.Columns) != 1 || page.Columns[0].ID != "unavailable" || page.Columns[0].Total != 3 {
		t.Fatal("omitting the relation must not expose assignment", page, err)
	}
	for _, tc := range []struct {
		group, column, id string
		count             int
	}{
		{"assignee", "unavailable", hidden.ID, 1},
		{"assignee", "unassigned", own.ID, 2},
		{"deadline", "undated", own.ID, 1},
		{"deadline", tomorrow.Format(time.DateOnly), due.ID, 1},
	} {
		for _, scope := range []string{"all", "inbox"} {
			query := tasks.Query{Scope: scope, GroupBy: tc.group, Column: tc.column, Fields: []string{tc.group}, Limit: 1}
			if tc.group == "deadline" {
				query.DeadlineWeek, query.WeekStart = true, "today"
			}
			page, err = repo.TaskWorkspace(ctx, reader, query)
			if err != nil || len(page.Items) != 1 || page.Items[0].ID != tc.id || len(page.Columns) != 1 || page.Columns[0].Total != tc.count {
				t.Fatal("wrong authorized column", scope, tc, page, err)
			}
		}
	}
	// A hidden assignee has no effect on Inbox membership. A hidden list
	// cannot be treated as an empty list, even when projecting only names.
	if err := repo.publishACL(ctx, admin, "Task", records.ObjectACL{OwnerField: "assignee", Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"list": metadata.AccessOwn}},
	}}); err != nil {
		t.Fatal(err)
	}
	for _, group := range []string{"", "assignee"} {
		page, err = repo.TaskWorkspace(ctx, reader, tasks.Query{Scope: "inbox", GroupBy: group, Fields: []string{"name"}, IncludeTotal: true})
		if err != nil || len(page.Items) != 2 || page.Total == nil || *page.Total != 2 || page.Items[0].ID != own.ID || page.Items[1].ID != due.ID {
			t.Fatal("inbox with a restricted list field", group, page, err)
		}
	}
}

func TestTaskPlanRechecksDeadlineOnDrop(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	actor := discussionMember(t, repo, admin, "editor@example.com")
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Editor", "key": "editor", "users": []any{map[string]any{"id": actor.SubjectID}},
	})
	policy := records.ObjectACL{OwnerField: "assignee", Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all"},
		{RoleID: role.ID, Action: "update", Scope: "all"},
	}}
	if err := repo.publishACL(ctx, admin, "Task", policy); err != nil {
		t.Fatal(err)
	}
	row := fCreate(t, repo, admin, "Task", map[string]any{"name": "Review", "deadline": "2026-03-06T17:00:00Z"})
	edit := []tasks.Edit{{ID: row.ID, Version: row.Version, Values: map[string]any{"deadline": nil}}}
	if _, err := repo.TaskPlan(ctx, actor, edit, true); err != nil {
		t.Fatal("preview", err)
	}
	policy.Grants[1].FieldAccess = map[string]metadata.AccessLevel{"deadline": metadata.AccessNone}
	if err := repo.publishACL(ctx, admin, "Task", policy); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.TaskPlan(ctx, actor, edit, false); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("unexpected result after losing deadline access", err)
	}
	current, err := repo.Get(ctx, admin, "Task", row.ID)
	if err != nil || current.Version != row.Version || current.Values["deadline"] != row.Values["deadline"] {
		t.Fatal("rejected drop changed the task", current, err)
	}
}

func TestTaskPlanRechecksAssignmentOnDrop(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	actor := discussionMember(t, repo, admin, "editor@example.com")
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Editor", "key": "editor", "users": []any{map[string]any{"id": actor.SubjectID}},
	})
	grant := func(action string) records.RoleGrant {
		return records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"}
	}
	if err := repo.publishACL(ctx, admin, "User", records.ObjectACL{Grants: []records.RoleGrant{grant("read")}}); err != nil {
		t.Fatal(err)
	}
	setAssignment := func(allowed bool) {
		t.Helper()
		policy := records.ObjectACL{OwnerField: "assignee", Grants: []records.RoleGrant{grant("read"), grant("update"), grant("relate")}}
		if allowed {
			policy.Grants = append(policy.Grants, grant("assign"))
		}
		if err := repo.publishACL(ctx, admin, "Task", policy); err != nil {
			t.Fatal(err)
		}
	}
	setAssignment(true)
	row := fCreate(t, repo, admin, "Task", map[string]any{"name": "Mix", "status": "in_progress", "assigneeId": actor.SubjectID})
	edit := []tasks.Edit{{ID: row.ID, Version: row.Version, Values: map[string]any{"assigneeId": admin.SubjectID}}}
	if _, err := repo.TaskPlan(ctx, actor, edit, true); err != nil {
		t.Fatal("preview", err)
	}
	setAssignment(false)
	if _, err := repo.TaskPlan(ctx, actor, edit, false); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("relate alone must not authorize a new assignee", err)
	}
	setAssignment(true)
	saved, err := repo.TaskPlan(ctx, actor, edit, false)
	if err != nil || len(saved.Items) != 1 || saved.Items[0].Values["assigneeId"] != admin.SubjectID || saved.Items[0].Values["status"] != "in_progress" {
		t.Fatal("reassign", saved, err)
	}
	edit[0].Version = saved.Items[0].Version
	edit[0].Values["assigneeId"] = nil
	if _, err = repo.TaskPlan(ctx, actor, edit, false); err != nil {
		t.Fatal("unassign", err)
	}
	free, err := repo.TaskWorkspace(ctx, actor, tasks.Query{Scope: "unassigned"})
	if err != nil || len(free.Items) != 1 || free.Items[0].ID != row.ID {
		t.Fatal("backlog after unassignment", free, err)
	}
}

func TestTaskWeeklyRecurrenceProducesOneSuccessorAfterReplay(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	base := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{
		"name": "Weekly report", "deadline": "2025-01-06T23:00:00Z",
		"repeat": "week", "repeatZone": "Asia/Tokyo", "repeatWeekdays": []any{"tue", "thu"},
		"repeatUntil": "2025-01-09T14:59:59Z",
	})
	job, err := f.queue.Claim(ctx, []string{TaskJobKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.RunTaskJob(ctx, job); err != nil {
		t.Fatal(err)
	}
	if _, err = f.RunTaskJob(ctx, job); err == nil {
		t.Fatal("duplicate job accepted")
	}
	rows, err := f.List(ctx, f.admin, "Task", records.ListOptions{Limit: 10})
	if err != nil || len(rows) != 2 {
		t.Fatal(rows, err)
	}
	for _, row := range rows {
		if row.ID != base.ID && (row.Values["deadline"] != "2025-01-08T23:00:00Z" || row.Values["repeatZone"] != "Asia/Tokyo") {
			t.Fatal(row)
		}
	}
	if _, err = f.queue.Claim(ctx, []string{TaskJobKind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("series should have ended", err)
	}
}

func TestTaskDatedReminders(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	now := time.Now().UTC()
	day := "day:" + now.Format(time.DateOnly)
	exactTime := now.Truncate(24 * time.Hour).Add(10*time.Hour + 15*time.Minute)
	at := "at:" + exactTime.Format(time.RFC3339)
	row := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{
		"name": "Appointment", "assigneeId": f.admin.SubjectID, "reminderOffsets": []any{day, at},
	})
	for _, invalid := range [][]any{{day, day}, {at, at}, {"day:2030-02-29"}, {"at:2030-03-03T09:00"}, {"at:2030-03-03T09:00:01Z"}} {
		if _, err := f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version, Values: map[string]any{"reminderOffsets": invalid}}); err == nil {
			t.Fatal("accepted malformed or repeated reminder", invalid)
		}
	}
	page, err := f.TaskWorkspace(ctx, f.admin, tasks.Query{Scope: "digest"})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != row.ID {
		t.Fatal("missing calendar day in digest", page, err)
	}
	for i := 0; i < 2; i++ {
		step := runQueuedTaskTimer(t, f.RecordRepository, f.queue)
		if step.Done != (i == 1) || i == 0 && !step.NotBefore.Equal(exactTime) {
			t.Fatal(step)
		}
	}
	var exact, digest int
	if err := f.pool.QueryRow(ctx, "SELECT count(*) FILTER (WHERE category='task_reminder'), count(*) FILTER (WHERE category='task_digest') FROM "+recordInbox+" WHERE record_id=$1", row.ID).Scan(&exact, &digest); err != nil || exact != 1 || digest != 1 {
		t.Fatal(exact, digest, err)
	}
}

func runQueuedTaskTimer(t *testing.T, repo *RecordRepository, queue *JobRepository) jobs.Step {
	t.Helper()
	ctx := t.Context()
	// Simulate a retry. The queue's eligibility time is no longer the scheduled day.
	if _, err := queue.db.Exec(ctx, "UPDATE mpcrm_jobs.jobs SET due=now() WHERE kind=$1 AND state='queued'", TaskJobKind); err != nil {
		t.Fatal(err)
	}
	job, err := queue.Claim(ctx, []string{TaskJobKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	step, err := repo.RunTaskJob(ctx, job)
	if err != nil || !step.Committed {
		t.Fatal(step, err)
	}
	return step
}

func TestTaskDigestAfterDowntime(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	today := time.Now().UTC().Truncate(24 * time.Hour)
	yesterday := today.Add(-time.Second)
	check := func(want int) {
		t.Helper()
		var n int
		if err := f.pool.QueryRow(ctx, "SELECT count(*) FROM "+recordInbox+" WHERE category='task_digest'").Scan(&n); err != nil || n != want {
			t.Fatalf("got %d digests, want %d: %v", n, want, err)
		}
	}
	fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{
		"name": "Late deadline", "assigneeId": f.admin.SubjectID, "deadline": yesterday.Format(time.RFC3339),
	})
	runQueuedTaskTimer(t, f.RecordRepository, f.queue)
	check(0)
	fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{
		"name": "Daily reminders", "assigneeId": f.admin.SubjectID,
		"reminderOffsets": []any{"day:" + yesterday.Format(time.DateOnly), "day:" + today.Format(time.DateOnly)},
	})
	if step := runQueuedTaskTimer(t, f.RecordRepository, f.queue); step.Done || !step.NotBefore.Equal(today.Add(8*time.Hour)) {
		t.Fatal(step)
	}
	check(0)
	runQueuedTaskTimer(t, f.RecordRepository, f.queue)
	check(1)
	fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{
		"name": "Same day", "assigneeId": f.admin.SubjectID, "deadline": today.Format(time.RFC3339),
	})
	runQueuedTaskTimer(t, f.RecordRepository, f.queue)
	check(1)
}

func TestTaskDigestAfterSkippedDelivery(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, nil)
	queue, err := repo.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	user := discussionMember(t, repo, admin, "member@example.com")
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Member", "key": "member", "users": []any{map[string]any{"id": user.SubjectID}},
	})
	grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}
	day := "day:" + time.Now().UTC().Format(time.DateOnly)
	for _, feed := range []bool{false, true} {
		if feed {
			grants = append(grants, records.RoleGrant{RoleID: role.ID, Action: "read_feed", Scope: "all"})
		}
		if err := repo.publishACL(ctx, admin, "Task", records.ObjectACL{OwnerField: "assignee", Grants: grants}); err != nil {
			t.Fatal(err)
		}
		row := fCreate(t, repo, admin, "Task", map[string]any{
			"name": "Assignment", "assigneeId": user.SubjectID, "reminderOffsets": []any{day},
		})
		runQueuedTaskTimer(t, repo.RecordRepository, queue)
		var delivered bool
		if err := pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+recordInbox+" WHERE category='task_digest' AND record_id=$1 AND recipient_id=$2)", row.ID, user.SubjectID).Scan(&delivered); err != nil || delivered != feed {
			t.Fatalf("read_feed=%t, delivered=%t: %v", feed, delivered, err)
		}
	}
}

func TestTaskRemindersCoincideAndMove(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	start := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
	stamp := start.Format(time.RFC3339)
	row := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{
		"name": "Call", "start": stamp, "assigneeId": f.admin.SubjectID,
		"reminderMinutes": 0, "reminderOffsets": []any{"at:" + stamp},
	})
	job, err := f.queue.Claim(ctx, []string{TaskJobKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if step, err := f.RunTaskJob(ctx, job); err != nil || !step.Committed || !step.Done {
		t.Fatal(step, err)
	}
	// Moving an event to an even earlier time must never re-arm the
	// already delivered fixed instant when the worker advances again.
	if _, err := f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version, Values: map[string]any{
		"start": start.Add(-time.Hour).Format(time.RFC3339),
	}}); err != nil {
		t.Fatal(err)
	}
	var next *time.Time
	var delivered int
	if err := f.pool.QueryRow(ctx, "SELECT reminder_at,(SELECT count(*) FROM "+recordInbox+" WHERE record_id=$1 AND category='task_reminder') FROM "+taskState+" WHERE id=$1", row.ID).Scan(&next, &delivered); err != nil || delivered != 1 || next != nil {
		t.Fatal(delivered, next, err)
	}
}

func TestTaskRecurrenceCreatesBeforeNextStart(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	next := time.Now().UTC().Truncate(time.Second).Add(10 * time.Minute)
	base := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{
		"name": "Daily", "start": next.Add(-24 * time.Hour).Format(time.RFC3339),
		"end":    next.Add(-23 * time.Hour).Format(time.RFC3339),
		"repeat": "day", "repeatZone": "UTC", "repeatUntil": next.Format(time.RFC3339),
		"assigneeId": f.admin.SubjectID, "reminderMinutes": 60, "reminderOffsets": []any{"15", "0"},
	})
	for range 10 {
		job, err := f.queue.Claim(ctx, []string{TaskJobKind}, time.Minute)
		if errors.Is(err, jobs.ErrEmpty) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if _, err = f.RunTaskJob(ctx, job); err != nil {
			t.Fatal(err)
		}
	}
	var start, due time.Time
	var count int
	err := f.pool.QueryRow(ctx, `SELECT o.`+attr("start")+`, s.reminder_at,
 (SELECT count(*) FROM `+recordInbox+` WHERE record_id=s.id AND category='task_reminder')
 FROM `+taskState+` s JOIN `+objectTable("Task")+` o USING(id) WHERE s.series=$1 AND s.ordinal=1`, base.ID).Scan(&start, &due, &count)
	if err != nil || !start.Equal(next) || !due.Equal(next) || count != 2 {
		t.Fatal("expected two reminders on the existing successor before its start", start, due, count, err)
	}
}

func TestTaskRecurrenceEarlyCompletion(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	deadline := time.Now().UTC().Truncate(time.Second).Add(6 * time.Hour)
	row := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{
		"name": "Report", "deadline": deadline.Format(time.RFC3339), "repeat": "day", "repeatZone": "UTC",
	})
	if _, err := f.queue.Claim(ctx, []string{TaskJobKind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("premature repeat", err)
	}
	if _, err := f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version, Values: map[string]any{"status": "completed"}}); err != nil {
		t.Fatal(err)
	}
	job, err := f.queue.Claim(ctx, []string{TaskJobKind}, time.Minute)
	if err != nil {
		t.Fatal("completion must make the successor due", err)
	}
	if _, err = f.RunTaskJob(ctx, job); err != nil {
		t.Fatal(err)
	}
	rows, err := f.List(ctx, f.admin, "Task", records.ListOptions{Limit: 10})
	if err != nil || len(rows) != 2 {
		t.Fatal(rows, err)
	}
	for _, task := range rows {
		if task.ID != row.ID && (task.Values["deadline"] != deadline.Add(24*time.Hour).Format(time.RFC3339) || task.Values["status"] != "open") {
			t.Fatal(task)
		}
	}
	if _, err := f.queue.Claim(ctx, []string{TaskJobKind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("premature third task", err)
	}
}

func TestTaskRecurrenceTimingSurvivesReminderEditsAndUpgrade(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	start := time.Now().UTC().Truncate(time.Second).Add(24 * time.Hour)
	end := start.Add(time.Hour)
	deadline := end.Add(time.Hour)
	row := fCreate(t, f.RecordRepository, f.admin, "Task", map[string]any{
		"name": "Review", "start": start.Format(time.RFC3339), "end": end.Format(time.RFC3339), "deadline": deadline.Format(time.RFC3339),
		"repeat": "day", "repeatZone": "UTC", "assigneeId": f.admin.SubjectID,
	})
	check := func(want time.Time) {
		t.Helper()
		var due, next time.Time
		err := f.pool.QueryRow(ctx, `SELECT j.due,s.next_at FROM mpcrm_jobs.jobs j JOIN `+taskState+` s ON j.payload->>'ID'=s.id::text
 WHERE s.id=$1 AND j.kind=$2 AND j.payload->>'Kind'='repeat' AND j.payload->>'Revision'=s.generation::text`, row.ID, TaskJobKind).Scan(&due, &next)
		if err != nil || !due.Equal(want) || !next.Equal(start.Add(24*time.Hour)) {
			t.Fatal("creation and planned start", due, next, err)
		}
	}
	check(deadline)
	for _, value := range []any{15, 525600, nil} {
		var err error
		row, err = f.Update(ctx, f.admin, "Task", row.ID, records.Change{Version: row.Version, Values: map[string]any{"reminderMinutes": value}})
		if err != nil {
			t.Fatal(err)
		}
		check(deadline)
	}
	if _, err := f.pool.Exec(ctx, `UPDATE mpcrm_jobs.jobs j SET requested_start=s.next_at,due=s.next_at FROM `+taskState+` s
 WHERE j.payload->>'ID'=s.id::text AND s.id=$1 AND j.payload->>'Revision'=s.generation::text AND j.payload->>'Kind'='repeat'`, row.ID); err != nil {
		t.Fatal(err)
	}
	check(start.Add(24 * time.Hour))
	for range 2 {
		if _, err := (&Service{sessionPool: f.pool}).OpenJobs(ctx); err != nil {
			t.Fatal(err)
		}
		check(deadline)
	}
}
