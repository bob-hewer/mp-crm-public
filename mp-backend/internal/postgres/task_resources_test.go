package postgres

import (
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"testing"
	"time"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

func TestTaskResourceBacklogSources(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, pipelineFiles(scheduledDeal))
	type obj = map[string]any
	l := fCreate(t, r, p, "TaskList", obj{"name": "Bookings", "bookingEnabled": true})
	other := fCreate(t, r, p, "TaskList", obj{"name": "Other", "bookingEnabled": false})
	room := fCreate(t, r, p, "PlanningResource", obj{"name": "Studio", "kind": "place", "capacity": 1, "timeZone": "UTC"})
	links := []any{obj{"id": room.ID}}
	board := fCreate(t, r, p, "TaskBoard", obj{"name": "Visits", "listId": l.ID, "resources": links})
	crmBoard := fCreate(t, r, p, "TaskBoard", obj{"name": "Recordings", "crmObject": "Deal", "resources": links})
	fCreate(t, r, p, "Task", obj{"name": "Outside"})
	fCreate(t, r, p, "Task", obj{"name": "No board", "listId": l.ID})
	for _, name := range []string{"First", "Second"} {
		fCreate(t, r, p, "Task", obj{"name": name, "listId": l.ID, "boardId": board.ID})
	}
	deal := fCreate(t, r, p, "Deal", obj{"name": "Project"})
	roots, err := r.TaskWorkspace(ctx, p, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(roots.Items) != 1 {
		t.Fatal(roots, err)
	}
	fCreate(t, r, p, "Task", obj{"name": "Session", "parentTaskId": roots.Items[0].ID, "boardId": crmBoard.ID})
	catalog, err := r.ObjectCatalog(ctx, p)
	if err != nil {
		t.Fatal(err)
	}
	var enabled bool
	for _, item := range catalog.Items {
		if item.Object == "Deal" {
			enabled = item.BookingEnabled
		}
	}
	if !enabled {
		t.Fatal("enabled source missing")
	}
	all, err := r.ResourceBacklog(ctx, p, planning.Backlog{})
	if err != nil || len(all.Items) != 3 {
		t.Fatal("global selection", all, err)
	}
	crm, err := r.ResourceBacklog(ctx, p, planning.Backlog{SourceObject: "Deal"})
	if err != nil || len(crm.Items) != 1 || crm.Items[0].Values["name"] != "Session" {
		t.Fatal("object selection", crm, err)
	}
	query := planning.Backlog{Page: planning.Page{Limit: 1}, ListID: l.ID}
	first, err := r.ResourceBacklog(ctx, p, query)
	if err != nil || len(first.Items) != 1 || first.NextCursor == "" || first.Items[0].Values["listId"] != l.ID {
		t.Fatal(first, err)
	}
	query.Cursor = first.NextCursor
	second, err := r.ResourceBacklog(ctx, p, query)
	if err != nil || len(second.Items) != 1 || second.NextCursor != "" || second.Items[0].ID == first.Items[0].ID {
		t.Fatal(second, err)
	}
	for _, invalid := range []planning.Backlog{
		{ListID: other.ID}, {SourceObject: "User"}, {ListID: l.ID, SourceObject: "Deal"}, {Page: query.Page},
	} {
		if _, err := r.ResourceBacklog(ctx, p, invalid); !errors.Is(err, records.ErrInvalid) {
			t.Fatal(invalid, err)
		}
	}
}

func TestRestoreArchiveBookingSources(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	type obj = map[string]any
	admin, order, root, linked, other := records.NewID(), records.NewID(), records.NewID(), records.NewID(), records.NewID()
	row := func(id string, values, relations obj) obj {
		values["record_id"] = id
		return obj{"identity": obj{"id": id, "version": 1, "created_by_user_id": admin}, "values": values, "relations": relations}
	}
	entity := func(name string, enabled bool) obj {
		return obj{"formatVersion": 2, "key": name, "titleField": "name", "fields": obj{"name": obj{"type": "short_text"}},
			"ui": obj{"tasksEnabled": true, "bookingEnabled": enabled}}
	}
	source := func(name string, enabled bool) obj {
		return obj{"list_id": name, "crm_owner": name, "revision": 1, "record_owner": nil, "resource_ids": nil,
			"crm_options": obj{"manualBooking": enabled, "subtaskDepth": 4}, "auto_schedule_parents": false}
	}
	archive := migrationArchive(t, obj{
		"access":         obj{},
		"records:User":   obj{admin: row(admin, obj{"accountType": "human", "isSystemAdministrator": true}, obj{})},
		"entity:Order":   entity("Order", false),
		"entity:Invoice": entity("Invoice", true),
		"records:Order":  obj{order: row(order, obj{"name": "Session"}, obj{})},
		"collaboration":  obj{"mp_crm_task_root/1": obj{"object_key": "Order", "record_id": order, "task_id": root}},
		"records:Task": obj{
			root: row(root, obj{"name": "Session", "isCrmRoot": true}, obj{}),
			// A direct reference to the same order does not place the task in its CRM backlog.
			linked: row(linked, obj{"name": "Booking"}, obj{
				"contexts": []obj{{"source_id": linked, "target_object_id": "Order", "target_id": order}},
			}),
			other: row(other, obj{"name": "Unrelated"}, obj{}),
		},
		"settings": obj{
			`mp_task_board_list/["Order"]`:   source("Order", true),
			`mp_task_board_list/["Invoice"]`: source("Invoice", false),
		},
	})
	process := func(digest string) (transfer.Review, error) {
		return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
	}
	preview, err := process("")
	if err != nil || len(preview.Warnings) != 0 || f.catalog.Snapshot().Digest() != f.base {
		t.Fatal(err, preview.WarningDetails)
	}
	if done, err := process(preview.Digest); err != nil || len(done.Warnings) != 0 {
		t.Fatal(err, done.WarningDetails)
	}
	f.launch(t)
	contexts, err := f.repo.TaskContexts(ctx, f.actor, linked, 0)
	if err != nil || len(contexts.Items) != 1 || contexts.Items[0].ID != order || !contexts.Multiple {
		t.Fatal("expected an ordinary reference to the order", contexts, err)
	}
	page, err := f.repo.ResourceBacklog(ctx, f.actor, planning.Backlog{SourceObject: "Order"})
	if err != nil || len(page.Items) != 0 {
		t.Fatal("an enabled source alone cannot make the root bookable", page, err)
	}
	if _, err := f.repo.ResourceBacklog(ctx, f.actor, planning.Backlog{SourceObject: "Invoice"}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("disabled CRM source", err)
	}
}

func priorTaskFixture(t *testing.T) (*Service, *metadata.Catalog, *aclFixture, iam.Principal) {
	t.Helper()
	ctx := t.Context()
	db := &Service{sessionPool: testmetadata.Database(t)}
	next, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defs := next.Definitions()
	delete(defs.Objects["TaskBoard"].Fields, "autoBooking")
	delete(defs.Protection["objects/TaskBoard"].Fields, "autoBooking")
	defs.Objects["PlanningResource"].Settings["indexes"] = []byte(`{"fields":[{"field":"contact","unique":true}]}`)
	for _, field := range []string{"kind", "requiresPresence", "wipLimit"} {
		delete(defs.Objects["ResourceSection"].Fields, field)
		delete(defs.Protection["objects/ResourceSection"].Fields, field)
	}
	for _, field := range []string{"requestedPerformers", "requestedResources", "completedAt", "isCrmRoot"} {
		delete(defs.Objects["Task"].Fields, field)
		delete(defs.Objects["Task"].Relations, field)
		delete(defs.Protection["objects/Task"].Fields, field)
	}
	// The pre-upgrade factory marked the two archive snapshots as hidden.
	// Only that historical shape qualifies for promotion to native fields.
	for _, field := range []string{"importedCompletedAt", "importedCrmRoot"} {
		defs.Objects["Task"].Fields[field].Settings["hidden"] = json.RawMessage("true")
	}
	old, err := metadata.Compile(defs)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.PublishCatalog(ctx, old, true); err != nil {
		t.Fatal(err)
	}
	accounts := db.Accounts()
	if err := iam.NewRegistration(accounts).Register(ctx, "requestadmin", "test request upgrade", nil); err != nil {
		t.Fatal(err)
	}
	user, _, err := accounts.Credential(ctx, "requestadmin")
	if err != nil {
		t.Fatal(err)
	}
	return db, next, newACLFixture(db, old, nil), iam.Principal{SubjectID: user}
}

func TestTaskSnapshotUpgrade(t *testing.T) {
	ctx := t.Context()
	db, next, prior, admin := priorTaskFixture(t)
	makeTask := func(status string) records.Row {
		return fCreate(t, prior, admin, "Task", map[string]any{"name": "Original", "status": status})
	}
	closed, blank := makeTask("completed"), makeTask("completed")
	reopened, finishedAgain, restored := makeTask("open"), makeTask("open"), makeTask("open")
	const when = "2021-01-03T08:30:00Z"
	if _, err := db.sessionPool.Exec(ctx, "UPDATE "+accountRegistration+" SET archive_restored=true WHERE singleton"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.sessionPool.Exec(ctx, "UPDATE "+objectTable("Task")+" SET "+attr("importedCompletedAt")+"=$1,"+
		attr("importedCrmRoot")+"=(id=$2) WHERE id<>$3", when, closed.ID, blank.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := prior.Update(ctx, admin, "Task", finishedAgain.ID, records.Change{Version: finishedAgain.Version, Values: map[string]any{"status": "completed"}}); err != nil {
		t.Fatal(err)
	}
	if err := prior.Delete(ctx, admin, "Task", restored.ID, restored.Version); err != nil {
		t.Fatal(err)
	}
	if _, err := prior.RestoreWithValues(ctx, admin, "Task", restored.ID, restored.Version+1, map[string]any{"status": "completed"}); err != nil {
		t.Fatal(err)
	}
	if err := db.PublishCatalog(ctx, next, false); err != nil {
		t.Fatal(err)
	}
	db.PrepareRecordModel(next)
	r := newACLFixture(db, next, nil)
	read := func(id string) records.Row {
		t.Helper()
		row, err := r.Get(ctx, admin, "Task", id)
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	current := read(closed.ID)
	if current.Version != closed.Version || current.Values["completedAt"] != when || current.Values["isCrmRoot"] != true ||
		current.Values["importedCompletedAt"] != when || current.Values["importedCrmRoot"] != true {
		t.Fatal("missing snapshot", current)
	}
	for _, id := range []string{reopened.ID, finishedAgain.ID, restored.ID, blank.ID} {
		if row := read(id); row.Values["completedAt"] != nil || row.Values["isCrmRoot"] == true {
			t.Fatal("stale or fabricated value", row)
		}
	}
	if read(reopened.ID).Values["isCrmRoot"] != false || read(blank.ID).Values["isCrmRoot"] != nil {
		t.Fatal("an explicit false must remain distinct from an absent flag")
	}
	var linked bool
	if err := db.sessionPool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+taskContexts+" WHERE task_id=$1)", closed.ID).Scan(&linked); err != nil || linked {
		t.Fatal("a flag cannot create a link", err)
	}
	// A later, unrelated publication must respect both an explicit false
	// and a cleared timestamp, even though the snapshots remain unchanged.
	if _, err := db.sessionPool.Exec(ctx, "UPDATE "+objectTable("Task")+" SET "+attr("completedAt")+"=NULL,"+attr("isCrmRoot")+"=false WHERE id=$1", closed.ID); err != nil {
		t.Fatal(err)
	}
	const laterCompletion = "2024-01-03T08:30:00Z"
	if _, err := db.sessionPool.Exec(ctx, "UPDATE "+objectTable("Task")+" SET "+attr("completedAt")+"=$1 WHERE id=$2", laterCompletion, finishedAgain.ID); err != nil {
		t.Fatal(err)
	}
	if err := db.PublishCatalog(ctx, next, false); err != nil {
		t.Fatal(err)
	}
	defs := next.Definitions()
	defs.Objects["Task"].Fields["extraNote"] = metadata.Field{Type: "short_text"}
	later, err := metadata.Compile(defs)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.PublishCatalog(ctx, later, false); err != nil {
		t.Fatal(err)
	}
	var kept bool
	if err := db.sessionPool.QueryRow(ctx, "SELECT "+attr("completedAt")+" IS NULL AND NOT "+attr("isCrmRoot")+" AND "+
		attr("importedCrmRoot")+" AND "+attr("importedCompletedAt")+"=$1 FROM "+objectTable("Task")+" WHERE id=$2", when, closed.ID).Scan(&kept); err != nil || !kept {
		t.Fatal("replayed or lost snapshot", err)
	}
	if err := db.sessionPool.QueryRow(ctx, "SELECT "+attr("completedAt")+"=$1 FROM "+objectTable("Task")+" WHERE id=$2", laterCompletion, finishedAgain.ID).Scan(&kept); err != nil || !kept {
		t.Fatal("overwritten completion date", err)
	}
}

func TestTaskResourceRequestsUpgrade(t *testing.T) {
	ctx := t.Context()
	db, next, prior, admin := priorTaskFixture(t)
	user := admin.SubjectID
	type obj = map[string]any
	task := fCreate(t, prior, admin, "Task", obj{"name": "Original"})
	person := fCreate(t, prior, admin, "PlanningResource", obj{"name": "Arranger", "capacity": 2, "wipLimit": 1, "kind": "person", "contactId": user, "timeZone": "UTC", "allBookingUsers": false})
	if err := db.PublishCatalog(ctx, next, false); err != nil {
		t.Fatal(err)
	}
	db.PrepareRecordModel(next)
	r := newACLFixture(db, next, nil)
	guest := discussionMember(t, r, admin, "guest@example.com")
	room := fCreate(t, r, admin, "PlanningResource", obj{"name": "Room", "capacity": 1, "kind": "place", "timeZone": "UTC"})
	for _, test := range []struct{ field, valid, invalid string }{
		{"requestedPerformers", person.ID, room.ID},
		{"requestedResources", room.ID, person.ID},
	} {
		q := records.Query{CandidateField: test.field, Source: &records.QuerySource{Object: "Task", ID: task.ID}}
		page, err := r.Query(ctx, admin, "PlanningResource", q)
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != test.valid {
			t.Fatal("candidate filter", test.field, page, err)
		}
		ref := records.Ref{Object: "PlanningResource", ID: test.valid}
		if _, err := r.ChangeLink(ctx, guest, "Task", task.ID, test.field, ref, true, task.Version); err == nil {
			t.Fatal("unauthorized request")
		}
		if _, err := r.ChangeLink(ctx, admin, "Task", task.ID, test.field, records.Ref{Object: "PlanningResource", ID: test.invalid}, true, task.Version); err == nil {
			t.Fatal("wrong resource kind", test.field)
		}
		task, err = r.ChangeLink(ctx, admin, "Task", task.ID, test.field, ref, true, task.Version)
		if err != nil || task.Values["name"] != "Original" {
			t.Fatal("upgraded task", task, err)
		}
	}
	fCreate(t, r, admin, "Group", obj{"name": "Readers", "roles": []any{obj{"id": metadata.GeneralRoleID}}, "users": []any{obj{"id": guest.SubjectID}}})
	requester, err := r.Get(ctx, guest, "Task", task.ID)
	if err != nil || len(requester.Values["requestedPerformers"].([]any)) != 1 {
		t.Fatal("expected readable request", requester, err)
	}
	visible, err := r.Get(ctx, guest, "PlanningResource", person.ID)
	if err != nil || visible.Values["allBookingUsers"] != nil || visible.Values["allManagers"] != nil {
		t.Fatal("request must not expose protected resource grants", visible, err)
	}
	if _, err := r.Reserve(ctx, guest, reservationFixture(person)); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("a request alone must not grant booking access", err)
	}
	change := records.Change{Version: room.Version, Values: obj{"kind": "person"}}
	if _, err := r.Update(ctx, admin, "PlanningResource", room.ID, change); !errors.Is(err, records.ErrConflict) {
		t.Fatal("existing request must keep its kind", err)
	}
	if _, err := r.ChangeLink(ctx, admin, "Task", task.ID, "requestedResources", records.Ref{Object: "PlanningResource", ID: room.ID}, false, task.Version); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Update(ctx, admin, "PlanningResource", room.ID, change); err != nil {
		t.Fatal(err)
	}
	engineer := fCreate(t, r, admin, "PlanningResource", obj{"name": "Engineer", "capacity": 1, "wipLimit": 2, "kind": "person", "contactId": user, "timeZone": "UTC"})
	for i, role := range []records.Row{engineer, person} {
		board := fCreate(t, r, admin, "TaskBoard", obj{"name": "Session", "resources": []any{obj{"id": role.ID}}})
		job := fCreate(t, r, admin, "Task", obj{"name": "Session", "boardId": board.ID})
		cmd := reservationFixture(role)
		cmd.Start = cmd.Start.Add(time.Duration(i) * time.Hour)
		cmd.End = cmd.End.Add(time.Duration(i) * time.Hour)
		cmd.TaskID, cmd.TaskVersion, cmd.PerformerID = job.ID, job.Version, role.ID
		reserved, err := r.Reserve(ctx, admin, cmd)
		if err != nil || reserved.Values["performerId"] != role.ID {
			t.Fatal("independent roles", reserved, err)
		}
		assigned, err := r.Get(ctx, admin, "Task", job.ID)
		if err != nil || assigned.Values["assigneeId"] != user {
			t.Fatal("wrong assignee", assigned, err)
		}
	}
}

func TestTaskResourceUserPresence(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	type obj = map[string]any
	role := func(name string) records.Row {
		return fCreate(t, r, p, "PlanningResource", obj{"name": name, "capacity": 2, "kind": "person", "contactId": p.SubjectID, "timeZone": "UTC"})
	}
	engineer, guitarist, arranger := role("Engineer"), role("Guitarist"), role("Arranger")
	// Requested work, including a task with a month-long schedule, does
	// not itself occupy a minute of a person's calendar.
	fCreate(t, r, p, "Task", obj{"name": "Album", "status": "in_progress", "start": "2026-03-01T10:00:00Z",
		"end": "2026-04-01T10:00:00Z", "duration": 2678400, "assigneeId": p.SubjectID,
		"requestedPerformers": []any{obj{"id": arranger.ID}}})
	cmd := reservationFixture(engineer)
	query := planning.Availability{Interval: cmd.Interval, DurationSeconds: 300, Requirements: []planning.Requirement{
		{ResourceID: engineer.ID, Quantity: 1}, {ResourceID: guitarist.ID, Quantity: 1},
	}}
	if spans, err := r.Availability(ctx, p, query); err != nil || len(spans) != 1 {
		t.Fatal("long-running work blocked a recording", spans, err)
	}
	cmd.Allocations = append(cmd.Allocations, reservationFixture(guitarist).Allocations...)
	session, err := r.Reserve(ctx, p, cmd)
	if err != nil {
		t.Fatal("two roles within a single session", err)
	}
	query.Requirements = []planning.Requirement{{ResourceID: arranger.ID, Quantity: 1}}
	query.End = query.End.Add(30 * time.Minute)
	if spans, err := r.Availability(ctx, p, query); err != nil || len(spans) != 1 || !spans[0].Start.Equal(cmd.End) || !spans[0].End.Equal(query.End) {
		t.Fatal("occupied through another role", spans, err)
	}
	if _, err := r.Reserve(ctx, p, reservationFixture(arranger)); !errors.Is(err, records.ErrConflict) {
		t.Fatal("concurrent sessions for one user", err)
	}
	anonymous := fCreate(t, r, p, "PlanningResource", obj{"name": "Unlinked", "capacity": 2, "kind": "person", "timeZone": "UTC"})
	if _, err := r.Reserve(ctx, p, reservationFixture(anonymous)); err != nil {
		t.Fatal("unlinked person", err)
	}
	link := records.Change{Version: anonymous.Version, Values: obj{"contactId": p.SubjectID}}
	if _, err := r.Update(ctx, p, "PlanningResource", anonymous.ID, link); !errors.Is(err, records.ErrConflict) {
		t.Fatal("reassigning a busy role", err)
	}
	cmd.ID, cmd.Version = session.ID, session.Version
	cmd.Start, cmd.End = cmd.End, cmd.End.Add(time.Hour)
	// Two disjoint allocations in a session leave a real gap.
	cmd.Allocations[0].Window = &planning.Interval{Start: cmd.Start, End: cmd.Start.Add(20 * time.Minute)}
	cmd.Allocations[1].Window = &planning.Interval{Start: cmd.End.Add(-20 * time.Minute), End: cmd.End}
	moved, err := r.Reserve(ctx, p, cmd)
	if err != nil {
		t.Fatal("replace old occupancy", err)
	}
	if _, err := r.Update(ctx, p, "PlanningResource", anonymous.ID, link); err != nil {
		t.Fatal("assigning after reschedule", err)
	}
	query.Interval = cmd.Interval
	if spans, err := r.Availability(ctx, p, query); err != nil || len(spans) != 1 ||
		!spans[0].Start.Equal(cmd.Allocations[0].Window.End) || !spans[0].End.Equal(cmd.Allocations[1].Window.Start) {
		t.Fatal("gap between roles", spans, err)
	}
	if err := r.Release(ctx, p, planning.Release{ID: moved.ID, Version: moved.Version}); err != nil {
		t.Fatal(err)
	}
	if spans, err := r.Availability(ctx, p, query); err != nil || len(spans) != 1 || !spans[0].Start.Equal(cmd.Start) || !spans[0].End.Equal(cmd.End) {
		t.Fatal("released role", spans, err)
	}
}

func TestTaskResourceUserPresenceConcurrentReservations(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	results := make(chan error, 2)
	start := make(chan struct{})
	for _, name := range []string{"Engineer", "Guitarist"} {
		resource := fCreate(t, r, p, "PlanningResource", map[string]any{
			"name": name, "kind": "person", "capacity": 2, "contactId": p.SubjectID, "timeZone": "UTC",
		})
		go func() {
			<-start
			_, err := r.Reserve(ctx, p, reservationFixture(resource))
			results <- err
		}()
	}
	close(start)
	a, b := <-results, <-results
	if a != nil {
		a, b = b, a
	}
	if a != nil || !errors.Is(b, records.ErrConflict) {
		t.Fatal("one user cannot attend two sessions", a, b)
	}
}

func TestTaskResourceDurationOnlySection(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	type obj = map[string]any
	long := fCreate(t, r, p, "ResourceSection", obj{"name": "Studio projects", "kind": "person", "requiresPresence": false})
	live := fCreate(t, r, p, "ResourceSection", obj{"name": "Studio sessions", "kind": "person", "requiresPresence": true})
	arranger := fCreate(t, r, p, "PlanningResource", obj{"name": "Arranger", "capacity": 1, "kind": "person",
		"contactId": p.SubjectID, "timeZone": "UTC", "sectionId": long.ID})
	engineer := fCreate(t, r, p, "PlanningResource", obj{"name": "Engineer", "capacity": 1, "kind": "person",
		"contactId": p.SubjectID, "timeZone": "UTC", "sectionId": live.ID})
	board := fCreate(t, r, p, "TaskBoard", obj{"name": "Projects", "resources": []any{obj{"id": arranger.ID}}})
	fCreate(t, r, p, "Task", obj{"name": "Project", "boardId": board.ID, "status": "in_progress", "requestedPerformers": []any{obj{"id": arranger.ID}}})
	if page, err := r.ResourceBacklog(ctx, p, planning.Backlog{}); err != nil || len(page.Items) != 0 {
		t.Fatal("a duration-only board has nothing to reserve", page, err)
	}
	unavailable := reservationFixture(arranger)
	query := planning.Availability{Interval: unavailable.Interval, DurationSeconds: 300, Requirements: []planning.Requirement{{ResourceID: arranger.ID, Quantity: 1}}}
	if spans, err := r.Availability(ctx, p, query); err != nil || len(spans) != 0 {
		t.Fatal("only long-running tasks", spans, err)
	}
	if _, err := r.Reserve(ctx, p, unavailable); !errors.Is(err, records.ErrConflict) {
		t.Fatal("a duration-only role cannot be booked", err)
	}
	booking, err := r.Reserve(ctx, p, reservationFixture(engineer))
	if err != nil {
		t.Fatal("presence role during a project", err)
	}
	if _, err := r.Update(ctx, p, "PlanningResource", engineer.ID, records.Change{Version: engineer.Version, Values: obj{"sectionId": long.ID}}); !errors.Is(err, records.ErrConflict) {
		t.Fatal("cannot move booked resource to duration-only section", err)
	}
	changeMode := func() error {
		current, err := r.Get(ctx, p, "ResourceSection", live.ID)
		if err != nil {
			return err
		}
		_, err = r.Update(ctx, p, "ResourceSection", live.ID, records.Change{Version: current.Version, Values: obj{"requiresPresence": false}})
		return err
	}
	if err := changeMode(); !errors.Is(err, records.ErrConflict) || errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("cannot change section with active bookings", err)
	}
	if err := r.Release(ctx, p, planning.Release{ID: booking.ID, Version: booking.Version}); err != nil {
		t.Fatal(err)
	}
	if err := changeMode(); err != nil {
		t.Fatal("released booking blocked reconfiguration", err)
	}
}

func TestRestoreArchiveTaskResources(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	type obj = map[string]any
	user, contact, people, rooms := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	performer, engineer, room, task := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	row := func(id string, values obj, links map[string]string) obj {
		values["record_id"] = id
		edges := obj{}
		for key, target := range links {
			edges[key] = []obj{{"source_id": id, "target_id": target}}
		}
		return obj{"identity": obj{"id": id, "version": 1, "created_by_user_id": user}, "values": values, "relations": edges}
	}
	empty := records.NewID()
	unrequested := row(empty, obj{"name": "No requests"}, nil)
	unrequested["relations"] = obj{"requestedPerformers": []obj{}, "requestedResources": []obj{}}
	sections := obj{
		"layout:Task:detail": json.RawMessage(`{"entity":"Task","kind":"detail","formatVersion":5,
			"tabs":[{"id":"summary","widgets":[{"kind":"field","field":"requestedPerformers"},{"kind":"field","field":"requestedResources"}]}],
			"cardTabs":[{"id":"start","sectionIds":["summary"],"services":["resources"]}]}`),
		"records:User": obj{user: row(user, obj{"accountType": "human", "isSystemAdministrator": true}, map[string]string{"contact": contact})},
		"records:ResourceSection": obj{
			people: row(people, obj{"kind": "person", "name": "People"}, nil),
			rooms:  row(rooms, obj{"kind": "place", "name": "Rooms"}, nil),
		},
		"records:Performer": obj{
			performer: row(performer, obj{"name": "Arranger", "timeZone": "UTC"}, map[string]string{"contact": contact, "section": people}),
			engineer:  row(engineer, obj{"name": "Engineer", "timeZone": "UTC"}, map[string]string{"contact": contact, "section": people}),
		},
		"records:PlanningResource": obj{room: row(room, obj{"name": "Room", "capacity": 1, "timeZone": "UTC"}, map[string]string{"section": rooms})},
		"records:Task":             obj{task: row(task, obj{"name": "Request"}, map[string]string{"requestedPerformers": performer, "requestedResources": room}), empty: unrequested},
		"access":                   obj{},
	}
	withoutResources := maps.Clone(sections)
	for _, key := range []string{"records:ResourceSection", "records:Performer", "records:PlanningResource"} {
		withoutResources[key] = obj{}
	}
	withoutResources["records:Task"] = obj{empty: unrequested}
	first := migrationArchive(t, withoutResources)
	if report, err := first.Process(ctx, f.actor, transfer.Selection{Restore: true}, "", f.catalog, f.repo); err != nil || len(report.Warnings) != 0 {
		t.Fatal("empty catalog and requests", report, err)
	}
	archive := migrationArchive(t, sections)
	process := func(digest string) (transfer.Review, error) {
		return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
	}
	preview, err := process("")
	if err != nil || len(preview.Warnings) != 0 {
		t.Fatal(preview, err)
	}
	if _, err := process(preview.Digest); err != nil {
		t.Fatal(err)
	}
	f.launch(t)
	for _, shape := range []string{"compact", "detail"} {
		page, err := f.repo.EditorPage(ctx, f.actor, "Task", shape, nil, "")
		if err != nil || page.Layout == nil || !slices.Equal(page.Layout.Fields, []string{"requestedPerformers", "requestedResources"}) {
			t.Fatal(shape, page.Layout, err)
		}
		var tabs []struct{ Groups []struct{ Widget string } }
		if err := json.Unmarshal(page.Layout.Content, &tabs); err != nil || len(tabs) != 1 || len(tabs[0].Groups) != 2 || tabs[0].Groups[1].Widget != "resources" {
			t.Fatal(shape, tabs, err)
		}
	}
	blank, err := f.repo.Get(ctx, f.actor, "Task", empty)
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"requestedPerformers", "requestedResources"} {
		refs, ok := blank.Values[field].([]any)
		if !ok || len(refs) != 0 {
			t.Fatal("empty list", field, blank.Values)
		}
	}
	got, err := f.repo.Get(ctx, f.actor, "Task", task)
	if err != nil || got.Values["assigneeId"] != nil {
		t.Fatal("request must not assign", got, err)
	}
	for field, id := range map[string]string{"requestedPerformers": performer, "requestedResources": room} {
		refs, _ := got.Values[field].([]any)
		if len(refs) != 1 || refs[0].(obj)["id"] != id {
			t.Fatal(field, got.Values)
		}
	}
	for _, role := range []string{performer, engineer} {
		resource, err := f.repo.Get(ctx, f.actor, "PlanningResource", role)
		if err != nil || resource.Values["contactId"] != f.actor.SubjectID || resource.Values["allBookingUsers"] != false || resource.Values["allManagers"] != false {
			t.Fatal("wrong account or widened grants", resource, err)
		}
	}
	page, err := f.repo.TaskAssignments(ctx, f.actor, task)
	if err != nil || len(page.Items) != 0 {
		t.Fatal("request must not reserve", page, err)
	}
}

func TestTaskBoardReservationScope(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, pipelineFiles(scheduledDeal))
	type data = map[string]any
	add := func(object string, values data) records.Row {
		return fCreate(t, r, p, object, values)
	}
	room := add("PlanningResource", data{"name": "Studio", "kind": "place", "capacity": 1, "timeZone": "UTC"})
	person := add("PlanningResource", data{"name": "Arranger", "kind": "person", "capacity": 1, "timeZone": "UTC", "contactId": p.SubjectID})
	mic := add("PlanningResource", data{"name": "Microphone", "kind": "equipment", "capacity": 1, "timeZone": "UTC"})
	studio := add("TaskBoard", data{"name": "Recording", "crmObject": "Deal", "resources": []any{data{"id": room.ID}, data{"id": mic.ID}}})
	arrangements := add("TaskBoard", data{"name": "Arrangement", "crmObject": "Deal", "resources": []any{data{"id": person.ID}}})
	deal := add("Deal", data{"name": "Album"})
	roots, err := r.TaskWorkspace(ctx, p, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(roots.Items) != 1 {
		t.Fatal(roots, err)
	}
	task := add("Task", data{"name": "Vocals", "parentTaskId": roots.Items[0].ID, "boardId": studio.ID})
	cmd := reservationFixture(room)
	cmd.TaskID, cmd.TaskVersion = task.ID, task.Version
	mixed := cmd
	mixed.Allocations = append(mixed.Allocations, reservationFixture(person).Allocations...)
	if _, err = r.Reserve(ctx, p, mixed); !errors.Is(err, records.ErrConflict) {
		t.Fatal("resource of another board", err)
	}
	session, err := r.Reserve(ctx, p, cmd)
	if err != nil {
		t.Fatal("manual subset", err)
	}
	current, err := r.Get(ctx, p, "Task", task.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = r.Update(ctx, p, "Task", task.ID, records.Change{Version: current.Version, Values: data{"boardId": arrangements.ID}})
	if !errors.Is(err, records.ErrConflict) {
		t.Fatal("moved incompatible booking", err)
	}
	_, err = r.Update(ctx, p, "TaskBoard", studio.ID, records.Change{Version: studio.Version, Values: data{"autoBooking": true}})
	if !errors.Is(err, records.ErrConflict) {
		t.Fatal("made a missing allocation mandatory", err)
	}
	_, err = r.Update(ctx, p, "TaskBoard", studio.ID, records.Change{Version: studio.Version, Values: data{"resources": []any{}}})
	if !errors.Is(err, records.ErrConflict) {
		t.Fatal("disabled booked resources", err)
	}
	if err = r.Delete(ctx, p, "TaskBoard", studio.ID, studio.Version); !errors.Is(err, records.ErrConflict) {
		t.Fatal("deleted board with an active booking", err)
	}
	kept, err := r.Get(ctx, p, "Task", task.ID)
	if err != nil || kept.Version != current.Version || kept.Values["boardId"] != studio.ID || kept.Values["start"] != current.Values["start"] {
		t.Fatal(kept, err)
	}
	bookings, err := r.TaskAssignments(ctx, p, task.ID)
	if err != nil || len(bookings.Items) != 1 || bookings.Items[0].ID != session.ID || bookings.Items[0].Version != session.Version {
		t.Fatal(bookings, err)
	}
}

func TestTaskBoardBookingUpgrade(t *testing.T) {
	ctx := t.Context()
	db, next, prior, admin := priorTaskFixture(t)
	type data = map[string]any
	room := fCreate(t, prior, admin, "PlanningResource", data{"name": "Studio", "kind": "place", "capacity": 2, "timeZone": "UTC"})
	board := fCreate(t, prior, admin, "TaskBoard", data{"name": "Sessions", "resources": []any{data{"id": room.ID}}})
	legacy := fCreate(t, prior, admin, "Task", data{"name": "Existing"})
	cmd := reservationFixture(room)
	cmd.TaskID, cmd.TaskVersion = legacy.ID, legacy.Version
	session, err := prior.Reserve(ctx, admin, cmd)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.PublishCatalog(ctx, next, false); err != nil {
		t.Fatal(err)
	}
	db.PrepareRecordModel(next)
	r := newACLFixture(db, next, nil)
	current, err := r.Get(ctx, admin, "TaskBoard", board.ID)
	if err != nil || current.Values["autoBooking"] != true || current.Version != board.Version {
		t.Fatal("lost automatic board settings", current, err)
	}
	scheduled, err := r.Get(ctx, admin, "Task", legacy.ID)
	if err != nil || scheduled.Values["start"] != cmd.Start.Format(time.RFC3339) || scheduled.Values["end"] != cmd.End.Format(time.RFC3339) || scheduled.Values["boardId"] != nil {
		t.Fatal(scheduled, err)
	}
	changed, err := r.Update(ctx, admin, "Task", legacy.ID, records.Change{Version: scheduled.Version, Values: data{"status": "in_progress"}})
	if err != nil {
		t.Fatal("old booking blocked an unrelated task edit", err)
	}
	bookings, err := r.TaskAssignments(ctx, admin, legacy.ID)
	if err != nil || len(bookings.Items) != 1 || bookings.Items[0].ID != session.ID || bookings.Items[0].Version != session.Version {
		t.Fatal(bookings, err)
	}
	available, err := r.ResourceCalendar(ctx, admin, planning.Calendar{Interval: cmd.Interval, ResourceIDs: []string{room.ID}})
	if err != nil || len(available.Items) != 1 || available.Items[0].Values["bookingId"] != session.ID {
		t.Fatal(available, err)
	}
	if err = r.Release(ctx, admin, planning.Release{ID: session.ID, Version: session.Version, TaskVersion: changed.Version}); err != nil {
		t.Fatal(err)
	}
}

func TestTaskAutomaticBooking(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	type data = map[string]any
	room := fCreate(t, r, p, "PlanningResource", data{"name": "Studio", "kind": "place", "capacity": 1, "timeZone": "UTC"})
	mic := fCreate(t, r, p, "PlanningResource", data{"name": "Mic", "kind": "equipment", "capacity": 1, "timeZone": "UTC"})
	board := fCreate(t, r, p, "TaskBoard", data{"name": "Sessions", "autoBooking": true, "resources": []any{data{"id": room.ID}, data{"id": mic.ID}}})
	const start, end = "2026-03-02T10:00:00Z", "2026-03-02T11:00:00Z"
	task := fCreate(t, r, p, "Task", data{"name": "Private recording", "boardId": board.ID, "start": start, "end": end})
	booking, err := r.TaskAssignments(ctx, p, task.ID)
	if err != nil || len(booking.Items) != 1 || booking.Items[0].Values["name"] != "Sessions" {
		t.Fatal(booking, err)
	}
	for _, resource := range []string{room.ID, mic.ID} {
		slots, err := r.ResourceCalendar(ctx, p, planning.Calendar{Interval: reservationFixture(room).Interval, ResourceIDs: []string{resource}})
		if err != nil || len(slots.Items) != 1 || slots.Items[0].Values["bookingId"] != booking.Items[0].ID ||
			slots.Items[0].Values["start"] != start || slots.Items[0].Values["end"] != end {
			t.Fatal(slots, err)
		}
	}
	if _, err := r.Update(ctx, p, "Task", task.ID, records.Change{Version: task.Version, Values: data{"name": "Updated"}}); err != nil {
		t.Fatal("save returned a stale task version", err)
	}
}

func TestTaskAutomaticBookingConflict(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	type data = map[string]any
	room := fCreate(t, r, p, "PlanningResource", data{"name": "Studio", "kind": "place", "capacity": 1, "timeZone": "UTC"})
	mic := fCreate(t, r, p, "PlanningResource", data{"name": "Mic", "kind": "equipment", "capacity": 1, "timeZone": "UTC"})
	board := fCreate(t, r, p, "TaskBoard", data{"name": "Sessions", "autoBooking": true, "resources": []any{data{"id": room.ID}, data{"id": mic.ID}}})
	wanted := reservationFixture(mic)
	if _, err := r.Reserve(ctx, p, wanted); err != nil {
		t.Fatal(err)
	}
	waiting := fCreate(t, r, p, "Task", data{"name": "Waiting", "boardId": board.ID})
	period := data{"start": "2026-03-02T10:00:00Z", "end": "2026-03-02T11:00:00Z"}
	edits := []tasks.Edit{{ID: waiting.ID, Version: waiting.Version, Values: period}}
	for _, preview := range []bool{true, false} {
		_, err := r.TaskPlan(ctx, p, edits, preview)
		issues := records.ValidationIssues(err)
		if len(issues) != 1 || issues[0].ID != waiting.ID || issues[0].Code != "task_booking_busy" {
			t.Fatal("missing time conflict", preview, issues, err)
		}
	}
	if row, err := r.Get(ctx, p, "Task", waiting.ID); err != nil || row.Version != waiting.Version || row.Values["start"] != nil {
		t.Fatal("unconfirmed change", row, err)
	}
	slots, err := r.ResourceCalendar(ctx, p, planning.Calendar{Interval: wanted.Interval, ResourceIDs: []string{room.ID}})
	if err != nil || len(slots.Items) != 0 {
		t.Fatal("partial booking", slots, err)
	}

	h := replayHTTP{recordhttp.Handler{Repository: r, Snapshot: r.snapshot}, p}
	body := `{"changes":[{"id":"` + waiting.ID + `","version":1,"bookingBacklog":true,"values":{"start":"2026-03-02T10:00:00Z","end":"2026-03-02T11:00:00Z"}}]}`
	for range 2 {
		if status, _, err := h.execute(t, "POST", "/tasks/apply", body, "waiting"); err != nil || status != 200 {
			t.Fatal("confirm or replay", status, err)
		}
	}
	backlog, err := r.ResourceBacklog(ctx, p, planning.Backlog{})
	if err != nil || len(backlog.Items) != 1 || backlog.Items[0].ID != waiting.ID || backlog.Items[0].Version != 2 ||
		backlog.Items[0].Values["start"] != period["start"] || backlog.Items[0].Values["end"] != period["end"] {
		t.Fatal("desired interval", backlog, err)
	}
	if _, err := r.Update(ctx, p, "Task", waiting.ID, records.Change{Version: 2, Values: data{"status": "in_progress", "start": period["start"], "boardId": board.ID}}); err != nil {
		t.Fatal("unrelated edit retried a deferred booking", err)
	}
	changed := data{"start": "2026-03-02T11:00:00Z", "end": "2026-03-02T12:00:00Z"}
	saved, err := r.Update(ctx, p, "Task", waiting.ID, records.Change{Version: 3, Values: changed})
	if err != nil {
		t.Fatal(err)
	}
	booked, err := r.TaskAssignments(ctx, p, waiting.ID)
	if err != nil || len(booked.Items) != 1 || booked.Items[0].Values["start"] != changed["start"] {
		t.Fatal(booked, err)
	}
	if _, err = r.Update(ctx, p, "Task", waiting.ID, records.Change{Version: saved.Version, Values: period}); !errors.Is(err, records.ErrConflict) {
		t.Fatal("changed active reservation", err)
	}
	kept, err := r.TaskAssignments(ctx, p, waiting.ID)
	if err != nil || len(kept.Items) != 1 || kept.Items[0].ID != booked.Items[0].ID || kept.Items[0].Version != booked.Items[0].Version || kept.Items[0].Values["start"] != changed["start"] {
		t.Fatal("lost old reservation", kept, err)
	}
}

func TestTaskAutomaticBookingRecordAPI(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	type data = map[string]any
	room := fCreate(t, r, p, "PlanningResource", data{"name": "Studio", "kind": "place", "capacity": 1, "timeZone": "UTC"})
	board := fCreate(t, r, p, "TaskBoard", data{"name": "Sessions", "autoBooking": true, "resources": []any{data{"id": room.ID}}})
	h := replayHTTP{recordhttp.Handler{Repository: r, Snapshot: r.snapshot}, p}
	body := `{"values":{"name":"Visit","boardId":"` + board.ID + `","start":"2026-03-02T10:00:00Z","end":"2026-03-02T11:00:00Z"}}`
	for range 2 {
		if status, _, err := h.execute(t, "POST", "/records/Task", body, "visit"); err != nil || status != 201 {
			t.Fatal(status, err)
		}
	}
	if _, _, err := h.execute(t, "POST", "/records/Task", body, "other"); len(records.ValidationIssues(err)) != 1 {
		t.Fatal(err)
	}
	backlogBody := `{"bookingBacklog":true,` + body[1:]
	if _, _, err := h.execute(t, "POST", "/records/Task", backlogBody, "visit"); !errors.Is(err, records.ErrReplayKeyConflict) {
		t.Fatal("different decision with a committed key", err)
	}
	if status, _, err := h.execute(t, "POST", "/records/Task", backlogBody, "waiting"); err != nil || status != 201 {
		t.Fatal(status, err)
	}
	waiting, err := r.ResourceBacklog(ctx, p, planning.Backlog{})
	if err != nil || len(waiting.Items) != 1 || waiting.Items[0].Values["end"] != "2026-03-02T11:00:00Z" {
		t.Fatal(waiting, err)
	}
	slots, err := r.ResourceCalendar(ctx, p, planning.Calendar{Interval: reservationFixture(room).Interval, ResourceIDs: []string{room.ID}})
	if err != nil || len(slots.Items) != 1 {
		t.Fatal(slots, err)
	}
}

func TestTaskAutomaticBookingPlan(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	type data = map[string]any
	room := fCreate(t, r, p, "PlanningResource", data{"name": "Studio", "kind": "place", "capacity": 1, "timeZone": "UTC"})
	board := fCreate(t, r, p, "TaskBoard", data{"name": "Sessions", "autoBooking": true, "resources": []any{data{"id": room.ID}}})
	first := fCreate(t, r, p, "Task", data{"name": "Morning", "start": "2026-03-02T10:00:00Z", "end": "2026-03-02T11:00:00Z"})
	second := fCreate(t, r, p, "Task", data{"name": "Afternoon", "start": "2026-03-02T11:00:00Z", "end": "2026-03-02T12:00:00Z"})
	changes := []tasks.Edit{
		{ID: first.ID, Version: first.Version, Values: data{"boardId": board.ID}},
		{ID: second.ID, Version: second.Version, Values: data{"boardId": board.ID}},
	}
	for _, preview := range []bool{true, false} {
		if _, err := r.TaskPlan(ctx, p, changes, preview); err != nil {
			t.Fatal("move to automatic board", preview, err)
		}
		for _, task := range []records.Row{first, second} {
			bookings, err := r.TaskAssignments(ctx, p, task.ID)
			if err != nil || preview && len(bookings.Items) != 0 || !preview && (len(bookings.Items) != 1 || bookings.Items[0].Values["start"] != task.Values["start"]) {
				t.Fatal("bookings after move", preview, task.ID, bookings, err)
			}
		}
	}
}

func TestTaskAutomaticBookingBacklogChoice(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	type data = map[string]any
	room := fCreate(t, r, p, "PlanningResource", data{"name": "Studio", "kind": "place", "capacity": 1, "timeZone": "UTC"})
	board := fCreate(t, r, p, "TaskBoard", data{"name": "Sessions", "resources": []any{data{"id": room.ID}}})
	for _, automatic := range []bool{false, true} {
		task := fCreate(t, r, p, "Task", data{"name": "Waiting", "boardId": board.ID})
		if automatic {
			if _, err := r.Update(ctx, p, "TaskBoard", board.ID, records.Change{Version: board.Version, Values: data{"autoBooking": true}}); err != nil {
				t.Fatal(err)
			}
		}
		change := tasks.Edit{ID: task.ID, Version: task.Version, BookingBacklog: true, Values: data{
			"start": "2026-03-02T10:00:00Z", "end": "2026-03-02T11:00:00Z",
		}}
		if _, err := r.TaskPlan(ctx, p, []tasks.Edit{change}, false); err != nil {
			t.Fatal("backlog confirmation", automatic, err)
		}
		if page, err := r.ResourceBacklog(ctx, p, planning.Backlog{}); err != nil || len(page.Items) != 1 || page.Items[0].ID != task.ID {
			t.Fatal("confirmation unexpectedly reserved resources", automatic, page, err)
		}
		current, err := r.Get(ctx, p, "Task", task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := r.Update(ctx, p, "Task", task.ID, records.Change{Version: current.Version, Values: data{"status": "cancelled"}}); err != nil {
			t.Fatal(err)
		}
	}
}

func TestKanbanManualTaskBookingBacklog(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	type data = map[string]any
	room := fCreate(t, r, p, "PlanningResource", data{"name": "Studio", "kind": "place", "capacity": 1, "timeZone": "UTC"})
	board := fCreate(t, r, p, "TaskBoard", data{"name": "Sessions", "autoBooking": true, "resources": []any{data{"id": room.ID}}})
	if _, err := r.Reserve(ctx, p, reservationFixture(room)); err != nil {
		t.Fatal(err)
	}
	old := fCreate(t, r, p, "TaskStage", data{"boardId": board.ID, "outcome": "cancelled", "name": "Cancelled"})
	if _, err := r.Create(ctx, p, "TaskStage", records.Change{Values: data{"boardId": board.ID, "name": "Open"},
		ColumnRules: &records.ColumnRules{Required: json.RawMessage(`["start","end"]`)}}); err != nil {
		t.Fatal(err)
	}
	task := fCreate(t, r, p, "Task", data{"name": "Interview", "boardId": board.ID, "stageId": old.ID})
	move := func(confirmation string) string {
		return `{"object":"Task","id":"` + task.ID + `","version":1,"groupBy":"status","value":"open","position":{"boardVersion":1},` + confirmation +
			`"values":{"start":"2026-03-02T10:00:00Z","end":"2026-03-02T11:00:00Z"}}`
	}
	viewMove(t, r, p, "kanban", move(""), "busy", records.ErrInvalid)
	for range 2 {
		saved := viewMove(t, r, p, "kanban", move(`"bookingBacklog":true,`), "keep", nil)
		if saved.Version != 2 || saved.Values["status"] != "open" {
			t.Fatal("confirmed task", saved)
		}
	}
	backlog, err := r.ResourceBacklog(ctx, p, planning.Backlog{})
	if err != nil || len(backlog.Items) != 1 || backlog.Items[0].ID != task.ID || backlog.Items[0].Values["start"] != "2026-03-02T10:00:00Z" {
		t.Fatal("manual move lost backlog", backlog, err)
	}
}
