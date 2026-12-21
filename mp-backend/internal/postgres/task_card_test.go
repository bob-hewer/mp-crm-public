package postgres

import (
	"errors"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	"mpcrm/internal/iam"
	"mpcrm/internal/redis"
	"mpcrm/internal/testutil/draftredis"
	"mpcrm/resources"
)

func cardTaskDraft(t *testing.T, svc *drafts.Service, actor iam.Principal, values map[string]any) (records.Ref, int64) {
	t.Helper()
	d, err := svc.Open(t.Context(), actor, "Task", "")
	if err != nil {
		t.Fatal(err)
	}
	ref := records.Ref{Object: "Task", ID: d.ID}
	d, err = svc.Patch(t.Context(), actor, ref, d.Revision, records.DraftPatch{Values: values})
	if err != nil {
		t.Fatal(err)
	}
	return ref, d.Revision
}

func TestDraftTaskContextKeepsParentPlacement(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, pipelineFiles(scheduledDeal))
	store := redis.NewDraftStore(draftredis.Client(t))
	svc := drafts.NewService(store, repo.WithDraftExpiry(store.DraftExpiry))
	type values = map[string]any
	create := func(object string, data values) records.Row {
		t.Helper()
		return fCreate(t, repo, p, object, data)
	}
	source := records.Ref{Object: "Deal", ID: create("Deal", values{"name": "Recording"}).ID}
	var root records.Ref
	if err := repo.run(ctx, p, func(tx *recordTx) (err error) {
		root, err = tx.rootPeer(source)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	board := create("TaskBoard", values{"name": "Release"})
	stage := create("TaskStage", values{"name": "Rough", "boardId": board.ID})
	list := create("TaskList", values{"name": "Single", "boardId": board.ID})
	placement := values{"boardId": board.ID, "stageId": stage.ID, "listId": list.ID}
	if _, err := repo.Update(ctx, p, "Task", root.ID, records.Change{Version: 1, Values: placement}); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"Lyrics", "Artwork"} {
		ref, rev := cardTaskDraft(t, svc, p, values{"name": name})
		row, err := svc.SaveTask(ctx, p, ref, rev, records.TaskDraftSave{Context: source})
		if err != nil || row.Values["parentTaskId"] != root.ID {
			t.Fatal("wrong parent", row, err)
		}
		for key, id := range placement {
			if row.Values[key] != id {
				t.Fatal("wrong placement", key, row)
			}
		}
	}
	other := create("TaskList", values{"name": "Album"})
	ref, rev := cardTaskDraft(t, svc, p, values{"name": "Mix", "listId": other.ID})
	if _, err := svc.SaveTask(ctx, p, ref, rev, records.TaskDraftSave{Context: source}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("different list accepted", err)
	}
	// Attaching an existing task is an ordinary context, not a move.
	linked := create("Task", values{"name": "Invoice", "listId": other.ID})
	if err := repo.TaskContext(ctx, p, linked.ID, linked.Version, source, false); err != nil {
		t.Fatal(err)
	}
	row, err := repo.Get(ctx, p, "Task", linked.ID)
	if err != nil || row.Values["parentTaskId"] != nil || row.Values["listId"] != other.ID {
		t.Fatal("attachment moved an existing task", row, err)
	}
}

func TestDraftTaskContextCRMBoardColumn(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, pipelineFiles(scheduledDeal))
	store := redis.NewDraftStore(draftredis.Client(t))
	svc := drafts.NewService(store, repo.WithDraftExpiry(store.DraftExpiry))
	type values = map[string]any
	source := records.Ref{Object: "Deal", ID: fCreate(t, repo, p, "Deal", values{"name": "Recording"}).ID}
	board := fCreate(t, repo, p, "TaskBoard", values{"name": "Bookings", "crmObject": source.Object})
	stage := fCreate(t, repo, p, "TaskStage", values{"name": "Approved", "boardId": board.ID, "outcome": "completed"})
	ref, rev := cardTaskDraft(t, svc, p, values{
		"name": "Schedule", "boardId": board.ID, "stageId": stage.ID, "priority": "high",
		"start": "2026-03-02T09:00:00Z", "end": "2026-03-02T10:30:15Z", "duration": 5415,
		"allDay": false, "deadline": "2026-03-04T18:00:00Z",
	})

	// Choosing a column cannot assign a task to an arbitrary CRM record.
	if _, err := svc.Save(ctx, p, ref, rev); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("CRM task created without a record", err)
	}
	row, err := svc.SaveTask(ctx, p, ref, rev, records.TaskDraftSave{Context: source})
	if err != nil || row.Values["boardId"] != board.ID || row.Values["stageId"] != stage.ID || row.Values["status"] != "completed" {
		t.Fatal("lost the requested CRM board column", row, err)
	}
	roots, err := repo.TaskWorkspace(ctx, p, tasks.Query{Scope: "root", Object: source.Object, ID: source.ID})
	if err != nil || len(roots.Items) != 1 || roots.Items[0].ID != row.Values["parentTaskId"] || roots.Items[0].Values["boardId"] != nil {
		t.Fatal("expected an unchanged CRM root", roots, err)
	}
	page, err := repo.TaskWorkspace(ctx, p, tasks.Query{
		Scope: "crm", Object: source.Object, BoardID: board.ID, GroupBy: "stage",
		Fields: []string{"board", "stage", "priority", "start", "end", "duration", "allDay", "deadline"},
	})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != row.ID || len(page.Columns) != 1 || page.Columns[0].ID != stage.ID {
		t.Fatal("unexpected CRM board task", page, err)
	}
	saved := page.Items[0].Values
	if saved["priority"] != "high" || saved["allDay"] != false || saved["duration"] != int64(5415) ||
		saved["start"] != "2026-03-02T09:00:00Z" || saved["end"] != "2026-03-02T10:30:15Z" ||
		saved["deadline"] != "2026-03-04T18:00:00Z" {
		t.Fatal("quick entry lost the task schedule or priority", saved)
	}
	// If the parent is later placed on the board, an explicit backlog
	// selection must still win over the usual placement defaults.
	root := roots.Items[0]
	if _, err = repo.Update(ctx, p, "Task", root.ID, records.Change{Version: root.Version, Values: values{"boardId": board.ID}}); err != nil {
		t.Fatal(err)
	}
	ref, rev = cardTaskDraft(t, svc, p, values{"name": "Later", "boardId": nil})
	backlog, err := svc.SaveTask(ctx, p, ref, rev, records.TaskDraftSave{Context: source})
	if err != nil || backlog.Values["boardId"] != nil || backlog.Values["stageId"] != nil || backlog.Values["parentTaskId"] != root.ID {
		t.Fatal("lost the requested CRM backlog", backlog, err)
	}
}

func TestDraftTaskContextFirstChildrenShareOneRoot(t *testing.T) {
	ctx := t.Context()
	prior, pool, p := recordFixture(t, pipelineFiles(`{}`))
	type values = map[string]any
	card := fCreate(t, prior, p, "Deal", values{"name": "Recording"})
	target := records.Ref{Object: "Deal", ID: card.ID}
	ordinary := fCreate(t, prior, p, "Task", values{"name": "Invoice"})
	active, err := metadata.Load(resources.Factory(), pipelineFiles(`{"settings":{"tasksEnabled":true}}`))
	if err != nil {
		t.Fatal(err)
	}
	db := &Service{sessionPool: pool}
	if err = db.PublishCatalog(ctx, active, false); err != nil {
		t.Fatal(err)
	}
	repo := db.Records(func() *metadata.Catalog { return active })
	if err := repo.TaskContext(ctx, p, ordinary.ID, ordinary.Version, target, false); err != nil {
		t.Fatal(err)
	}
	store := redis.NewDraftStore(draftredis.Client(t))
	svc := drafts.NewService(store, repo.WithDraftExpiry(store.DraftExpiry))
	ref, rev := cardTaskDraft(t, svc, p, values{"name": "Mistake", "parentTaskId": ordinary.ID})
	if _, err = svc.SaveTask(ctx, p, ref, rev, records.TaskDraftSave{Context: target}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("ordinary link used as the owner", err)
	}
	current, err := repo.List(ctx, p, "Task", records.ListOptions{Limit: 10})
	if err != nil || len(current) != 1 || current[0].ID != ordinary.ID {
		t.Fatal("failed draft leaked a parent or child", current, err)
	}
	// Race two independent draft receipts against the same pre-existing card.
	type result struct {
		row records.Row
		err error
	}
	results := make(chan result, 2)
	first, firstRev := cardTaskDraft(t, svc, p, values{"name": "Mix"})
	second, secondRev := cardTaskDraft(t, svc, p, values{"name": "Artwork"})
	for ref, revision := range map[records.Ref]int64{first: firstRev, second: secondRev} {
		go func() {
			row, err := svc.SaveTask(ctx, p, ref, revision, records.TaskDraftSave{Context: target})
			results <- result{row, err}
		}()
	}
	a, b := <-results, <-results
	parent, _ := a.row.Values["parentTaskId"].(string)
	if a.err != nil || b.err != nil || parent == "" || parent == ordinary.ID || b.row.Values["parentTaskId"] != parent {
		t.Fatal(a, b)
	}
	current, err = repo.List(ctx, p, "Task", records.ListOptions{Limit: 10})
	if err != nil || len(current) != 4 {
		t.Fatal("expected one new root and two children", current, err)
	}
}

func TestDraftTaskContextRequiresAccessToParent(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, pipelineFiles(scheduledDeal))
	actor := discussionMember(t, repo, admin, "designer@example.com")
	type values = map[string]any
	create := func(object string, data values) records.Row {
		t.Helper()
		return fCreate(t, repo.RecordRepository, admin, object, data)
	}
	member := []any{values{"id": actor.SubjectID}}
	role := create("Role", values{"key": "design", "name": "Design", "users": member})
	for object, actions := range map[string][]string{
		"Deal": {"read", "relate"}, "Task": {"read", "create", "update", "relate"}, "TaskList": {"read"},
	} {
		var acl records.ObjectACL
		for _, action := range actions {
			acl.Grants = append(acl.Grants, records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"})
		}
		if err := repo.publishACL(ctx, admin, object, acl); err != nil {
			t.Fatal(err)
		}
	}
	source := records.Ref{Object: "Deal", ID: create("Deal", values{"name": "Release"}).ID}
	list := create("TaskList", values{"name": "Private", "private": true})
	var root records.Ref
	if err := repo.run(ctx, admin, func(tx *recordTx) (err error) {
		root, err = tx.rootPeer(source)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Update(ctx, admin, "Task", root.ID, records.Change{Version: 1, Values: values{"listId": list.ID}}); err != nil {
		t.Fatal(err)
	}
	store := redis.NewDraftStore(draftredis.Client(t))
	svc := drafts.NewService(store, repo.WithDraftExpiry(store.DraftExpiry))
	ref, rev := cardTaskDraft(t, svc, actor, values{"name": "Cover"})
	if _, err := svc.SaveTask(ctx, actor, ref, rev, records.TaskDraftSave{Context: source}); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("private parent", err)
	}
	if _, err := repo.Get(ctx, admin, "Task", ref.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("orphaned child", err)
	}
	if _, err := repo.Update(ctx, admin, "TaskList", list.ID, records.Change{Version: list.Version, Values: values{"members": member}}); err != nil {
		t.Fatal(err)
	}
	row, err := svc.SaveTask(ctx, actor, ref, rev, records.TaskDraftSave{Context: source})
	if err != nil || row.Values["parentTaskId"] != root.ID || row.Values["listId"] != list.ID {
		t.Fatal("retry with restored access", row, err)
	}
}

func TestDraftTaskBookingBacklogReplay(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, nil)
	store := redis.NewDraftStore(draftredis.Client(t))
	svc := drafts.NewService(store, repo.WithDraftExpiry(store.DraftExpiry))
	type data = map[string]any
	room := fCreate(t, repo, p, "PlanningResource", data{"name": "Room", "kind": "place", "capacity": 1, "timeZone": "UTC"})
	board := fCreate(t, repo, p, "TaskBoard", data{"name": "Visits", "autoBooking": true, "resources": []any{data{"id": room.ID}}})
	if _, err := repo.Reserve(ctx, p, reservationFixture(room)); err != nil {
		t.Fatal(err)
	}
	ref, revision := cardTaskDraft(t, svc, p, data{"name": "Visit", "boardId": board.ID, "start": "2026-03-02T10:00:00Z", "end": "2026-03-02T11:00:00Z"})
	if _, err := svc.Save(ctx, p, ref, revision); len(records.ValidationIssues(err)) != 1 {
		t.Fatal("expected a booking conflict", err)
	}
	h := recordhttp.Handler{Repository: repo, Snapshot: repo.snapshot, Drafts: svc}
	for range 2 {
		body := fmt.Sprintf(`{"revision":%d,"bookingBacklog":true}`, revision)
		req := httptest.NewRequestWithContext(ctx, "POST", "/records/Task/drafts/"+ref.ID+"/save", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		route, _ := recordhttp.Match(req.URL.Path)
		res, err := h.Execute(httptest.NewRecorder(), req, p, route)
		if err != nil || res.Status != 201 || res.Body.(records.Row).ID != ref.ID {
			t.Fatal("save or replay", res, err)
		}
	}
	if _, err := svc.Save(ctx, p, ref, revision); !errors.Is(err, records.ErrReplayKeyConflict) {
		t.Fatal("replayed with a different booking choice", err)
	}
	page, err := repo.ResourceBacklog(ctx, p, planning.Backlog{})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != ref.ID || page.Items[0].Values["start"] != "2026-03-02T10:00:00Z" {
		t.Fatal(page, err)
	}
}
