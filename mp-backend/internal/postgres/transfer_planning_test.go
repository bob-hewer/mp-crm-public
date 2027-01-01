package postgres

import (
	"fmt"
	"slices"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
	"mpcrm/resources"
)

func TestTransferCollaborationArchiveWizard(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	type obj = map[string]any
	user, contact, section, performer, comment := records.NewID(), records.NewID(), records.NewID(), records.NewID(), records.NewID()
	row := func(id string, values obj, links map[string]string) obj {
		values["record_id"] = id
		edges := obj{}
		for key, target := range links {
			edges[key] = []obj{{"source_id": id, "target_id": target}}
		}
		return obj{"identity": obj{"id": id, "version": 1, "created_by_user_id": user}, "values": values, "relations": edges}
	}
	sections := obj{
		"records:User":            obj{user: row(user, obj{"accountType": "human", "isSystemAdministrator": true}, map[string]string{"contact": contact})},
		"records:ResourceSection": obj{section: row(section, obj{"kind": "person", "name": "People"}, nil)},
		"records:Performer":       obj{performer: row(performer, obj{"name": "Sample", "timeZone": "UTC", "workingHours": []string{"7 23:00-01:00"}}, map[string]string{"contact": contact, "section": section, "managers": user})},
		"access":                  obj{},
		"collaboration": obj{"mp_record_comment/1": obj{
			"id": comment, "record_id": performer, "author_id": user, "object_id": "Performer", "created_at": "2026-03-01T22:00:00Z",
			"body": obj{"type": "doc", "content": []obj{
				{"type": "paragraph", "content": []obj{{"type": "mention", "attrs": obj{"id": user, "label": "old account"}}, {"type": "text", "text": " Call"}, {"type": "hardBreak"}, {"type": "text", "text": "Soon", "marks": []obj{{"type": "bold"}}}}},
				{"type": "paragraph", "content": []obj{{"type": "text", "text": "Room", "marks": []obj{{"type": "link", "attrs": obj{"href": "https://example.test/plan"}}}}}},
			}},
		}},
	}
	archive := migrationArchive(t, sections)
	if !archive.RestoreAvailable() {
		t.Fatal("restore unavailable")
	}
	inventory, _, err := archive.Select(f.catalog.Snapshot(), f.actor.SubjectID, transfer.Selection{}, "")
	if err != nil || len(inventory.Selected)+len(inventory.Unsupported) != len(sections) {
		t.Fatal(inventory, err)
	}
	process := func(digest string) (transfer.Review, error) {
		return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
	}
	preview, err := process("")
	if err != nil || len(preview.Selected) != len(sections) || len(preview.Unsupported) != 0 || len(preview.Digest) != 64 || preview.Records != 4 ||
		!slices.Equal(preview.Warnings, []string{"legacy_comment_format"}) {
		t.Fatal(preview, err)
	}
	var untouched bool
	if err := f.db.sessionPool.QueryRow(ctx, `SELECT NOT EXISTS(SELECT FROM `+recordComments+` WHERE id=$1)`, comment).Scan(&untouched); err != nil || !untouched {
		t.Fatal(untouched, err)
	}
	receipt, err := process(preview.Digest)
	if err != nil || receipt.Digest != preview.Digest || !slices.Equal(receipt.Warnings, preview.Warnings) || !slices.Equal(receipt.Selected, preview.Selected) {
		t.Fatal(receipt, err)
	}
	f.launch(t)
	if f.catalog.Snapshot().Digest() != receipt.Revision {
		t.Fatal("revision changed on restart")
	}
	resource, err := f.repo.Get(ctx, f.actor, "PlanningResource", performer)
	if err != nil || resource.Values["contactId"] != f.actor.SubjectID || resource.Values["kind"] != "person" {
		t.Fatal(resource, err)
	}
	managers, _ := resource.Values["managers"].([]any)
	if len(managers) != 1 || managers[0].(obj)["id"] != f.actor.SubjectID || resource.Values["allManagers"] != false || resource.Values["allBookingUsers"] != false {
		t.Fatal("missing or widened resource permissions", resource)
	}
	start := time.Date(2026, 3, 1, 22, 0, 0, 0, time.UTC)
	available, err := f.repo.Availability(ctx, f.actor, planning.Availability{Interval: planning.Interval{Start: start, End: start.Add(4 * time.Hour)}, DurationSeconds: 60, Requirements: []planning.Requirement{{ResourceID: performer, Quantity: 1}}})
	if err != nil || len(available) != 1 || !available[0].Start.Equal(start.Add(time.Hour)) || !available[0].End.Equal(start.Add(3*time.Hour)) {
		t.Fatal(available, err)
	}
	page, err := f.repo.Comments(ctx, f.actor, records.Ref{Object: "PlanningResource", ID: performer}, "", 10)
	if err != nil || len(page.Items) != 1 || page.Items[0].Text != "Call\nSoon\nRoom https://example.test/plan" ||
		!slices.Equal(page.Items[0].Mentions, []string{f.actor.SubjectID}) || page.Items[0].AuthorID != f.actor.SubjectID {
		t.Fatal(page, err)
	}
}

func TestTransferCollaborationTaskSeries(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	if _, err := f.db.OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	type obj = map[string]any
	admin, author, task, old, series := records.NewID(), records.NewID(), records.NewID(), records.NewID(), records.NewID()
	verifier, err := iam.HashPassword(ctx, "synthetic password 1!")
	if err != nil {
		t.Fatal(err)
	}
	row := func(id string, values obj) obj {
		values["record_id"] = id
		return obj{"identity": obj{"id": id, "version": 3, "created_by_user_id": admin}, "values": values, "relations": obj{}}
	}
	assigned := func(id, due string) obj {
		item := row(id, obj{"name": "Call", "dueAt": due})
		item["relations"] = obj{"assignee": []obj{{"source_id": id, "target_id": admin}}}
		return item
	}
	reminder := func(id string) obj {
		return obj{"task_id": id, "recipient": admin, "rules": []obj{{"kind": "before_deadline", "minutes": 5}, {"kind": "before_deadline", "minutes": 20}}}
	}
	const anchor = "2099-01-31T12:00:00Z"
	const due = "2099-02-28T12:00:00Z"
	closed, removed := records.NewID(), records.NewID()
	done, trash := assigned(closed, due), assigned(removed, due)
	done["values"].(obj)["completed"] = true
	trash["identity"].(obj)["deleted_at"] = "2026-01-03T00:00:00Z"
	archive := migrationArchive(t, obj{
		"records:User": obj{
			admin:  row(admin, obj{"accountType": "human", "isSystemAdministrator": true}),
			author: row(author, obj{"accountType": "human", "isSystemAdministrator": false, "username": "scheduler", "displayName": "Scheduler"}),
		},
		"credentials":  obj{"auth_credential/1": obj{"user_id": author, "password_hash": verifier}},
		"records:Task": obj{task: assigned(task, due), old: assigned(old, "2001-02-03T08:00:00Z"), closed: done, removed: trash},
		"access":       obj{},
		"collaboration": obj{
			"mp_task_reminder/1":          reminder(task),
			"mp_task_reminder/2":          reminder(old),
			"mp_task_reminder/3":          reminder(closed),
			"mp_task_reminder/4":          reminder(removed),
			"mp_task_repeat_occurrence/1": obj{"task_id": task, "actor_id": author, "series_id": series, "active": true, "position": 2, "anchor_at": anchor, "slot_at": due, "rule": obj{"mode": "scheduled", "timeZone": "UTC", "unit": "month", "interval": 1, "until": "2099-03-31"}},
			"mp_task_repeat_occurrence/2": obj{"task_id": closed, "actor_id": author, "series_id": records.NewID(), "active": true, "position": 1, "anchor_at": due, "slot_at": due, "rule": obj{"mode": "scheduled", "timeZone": "UTC", "unit": "day", "interval": 1}},
		},
	})
	process := func(digest string) (transfer.Review, error) {
		return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
	}
	queue := func(n int) {
		t.Helper()
		var count int
		var ok bool
		err := f.db.sessionPool.QueryRow(ctx, `SELECT count(*),coalesce(bool_and(due>now() AND (
  payload->>'Kind'='repeat' AND subject_id=$2 OR payload->>'Kind'='reminder' AND subject_id=$3)),true)
  FROM mpcrm_jobs.jobs WHERE kind=$1`, TaskJobKind, author, f.actor.SubjectID).Scan(&count, &ok)
		if err != nil || !ok || count != n {
			t.Fatal(count, ok, err)
		}
	}
	preview, err := process("")
	if err != nil || !slices.Equal(preview.Warnings, []string{"legacy_task_repeat_timing"}) {
		t.Fatal(preview, err, records.ValidationIssues(err))
	}
	queue(0)
	if _, err := process(preview.Digest); err != nil {
		t.Fatal(err)
	}
	queue(2)
	var ok bool
	err = f.db.sessionPool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM `+taskState+`
 WHERE id=$1 AND series=$2 AND ordinal=1 AND generation=3 AND anchor_at=$3
 AND next_at='2099-03-31T12:00:00Z' AND reminder_at='2099-02-28T11:40:00Z')
 AND EXISTS(SELECT FROM `+taskState+` WHERE id=$4 AND reminder_at IS NULL)
 AND EXISTS(SELECT FROM `+taskState+` WHERE id=$5 AND reminder_at IS NULL AND next_at IS NULL)
 AND NOT EXISTS(SELECT FROM `+taskState+` WHERE id=$6)
 AND NOT EXISTS(SELECT FROM `+recordInbox+` WHERE category IN ('task_assignment','task_reminder','task_digest'))`, task, series, time.Date(2099, 1, 31, 12, 0, 0, 0, time.UTC), old, closed, removed).Scan(&ok)
	if err != nil || !ok {
		t.Fatal(ok, err)
	}
}

func TestTransferCollaborationTaskGraph(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	if _, err := f.db.OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	type obj = map[string]any
	admin, a, b, booking := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	row := func(id string, values obj, links map[string]string) obj {
		values["record_id"] = id
		edges := obj{}
		for key, target := range links {
			edges[key] = []obj{{"source_id": id, "target_id": target}}
		}
		return obj{"identity": obj{"id": id, "version": 1, "created_by_user_id": admin}, "values": values, "relations": edges}
	}
	sections := obj{
		"records:User": obj{admin: row(admin, obj{"accountType": "human", "isSystemAdministrator": true}, nil)},
		"access":       obj{},
	}
	choice := transfer.Selection{Restore: true}
	reject := func(code string) {
		t.Helper()
		archive := migrationArchive(t, sections)
		selection, _, err := archive.Select(f.catalog.Snapshot(), f.actor.SubjectID, choice, "")
		if err != nil || selection.Digest == "" {
			t.Fatal(err)
		}
		// Check both preview and apply, including rollback of the inserted rows.
		for _, digest := range []string{"", selection.Digest} {
			_, err := archive.Process(ctx, f.actor, choice, digest, f.catalog, f.repo)
			if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != code {
				t.Fatal(code, err, issues)
			}
			var clean bool
			err = f.db.sessionPool.QueryRow(ctx, `SELECT NOT EXISTS(SELECT FROM `+accountIdentities+` WHERE id IN ($1,$2,$3))
 AND NOT EXISTS(SELECT FROM mpcrm_jobs.jobs WHERE kind=$4)
 AND NOT EXISTS(SELECT FROM `+recordInbox+` WHERE category IN ('task_assignment','task_reminder','task_digest'))`, a, b, booking, TaskJobKind).Scan(&clean)
			if err != nil || !clean || f.catalog.Snapshot().Digest() != f.base {
				t.Fatal(clean, err)
			}
		}
	}
	sections["records:Task"] = obj{
		a: row(a, obj{"name": "First"}, map[string]string{"parent": b}),
		b: row(b, obj{"name": "Second"}, map[string]string{"parent": a}),
	}
	reject("task_cycle")

	const start, end = "2099-01-02T10:00:00Z", "2099-01-02T11:00:00Z"
	sections["records:Task"] = obj{a: row(a, obj{"name": "First", "startAt": start, "scheduledEndAt": end, "dueAt": end}, nil)}
	reservation := obj{"name": "Booking", "startAt": start, "scheduledEndAt": "2099-01-02T12:00:00Z"}
	sections["records:Booking"] = obj{booking: row(booking, reservation, map[string]string{"task": a})}
	reject("legacy_planning")

	reservation["scheduledEndAt"] = end
	archive := migrationArchive(t, sections)
	preview, err := archive.Process(ctx, f.actor, choice, "", f.catalog, f.repo)
	if err != nil {
		t.Fatal(err, records.ValidationIssues(err))
	}
	if _, err := archive.Process(ctx, f.actor, choice, preview.Digest, f.catalog, f.repo); err != nil {
		t.Fatal(err)
	}
}

func TestTransferCollaborationTaskWorkflowCancellation(t *testing.T) {
	catalog, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	tx := &recordTx{recordModel: newRecordModel(catalog)}
	view, err := tx.historyProjection(records.Ref{Object: "Task"}, metadata.RecordAccess{Admin: true}, metadata.ScopeAll)
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct{ extra, before, after string }{
		{"", "", `"cancelled"`},
		{`,"completed":{"fieldId":"Task.completed","fieldType":"boolean","before":false,"after":false}`, `"open"`, `"cancelled"`},
		{`,"taskOutcome":{"fieldId":"Task.taskOutcome","fieldType":"enum","before":"open","after":"success"}`, `"open"`, `"completed"`},
	} {
		plan := &transfer.RestorePlan{}
		raw := []byte(fmt.Sprintf(`{"sequence":1,"event_type":"record.update","record_id":"%s","object_id":"Task",
 "created_at":"2026-03-08T00:00:00Z","changes":{
 "workflowStatus":{"fieldId":"Task.workflowStatus","fieldType":"enum","before":"approval","after":"cancelled"}%s}}`, records.NewID(), test.extra))
		e, err := tx.parseArchivedEvent(raw, plan)
		if err != nil || len(plan.Warnings) != 0 || string(e.After.Columns["importedWorkflowStatus"]) != `"cancelled"` ||
			string(e.Before.Columns["status"]) != test.before || string(e.After.Columns["status"]) != test.after {
			t.Errorf("%s: %v %v %s -> %s", test.extra, err, plan.Warnings, e.Before.Columns["status"], e.After.Columns["status"])
		}
		if got, err := view.project(e.After, nil, 1); err != nil || got["importedWorkflowStatus"] != "cancelled" {
			t.Errorf("missing authorized workflow history: %v %v", got, err)
		}
	}
}

func TestTransferCollaborationTaskHistory(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{})
	task := fCreate(t, repo, p, "Task", map[string]any{"name": "Call"})
	board, stage, list := records.NewID(), records.NewID(), records.NewID()
	plan := &transfer.RestorePlan{Sections: map[string][]byte{
		"settings": []byte(fmt.Sprintf(`{"mp_task_type_catalog/1":{"types":[{"id":"custom","name":"Release"}]},"mp_task_board/1":{"id":"%[1]s","list_id":"%[3]s","definition":{"id":"%[1]s","name":"Board","stages":[{"id":"%[2]s","role":"failure"}]}}}`, board, stage, list)),
		"collaboration": []byte(fmt.Sprintf(`{"mp_record_feed/2":{"sequence":2,"event_type":"record.update","record_id":"%[1]s","author_id":"%[2]s","object_id":"Task",
 "created_at":"2026-03-05T00:00:00Z","changes":{
 "completed":{"fieldId":"Task.completed","fieldType":"boolean","before":false,"after":true},
 "taskOutcome":{"fieldId":"Task.taskOutcome","fieldType":"enum","before":"open","after":"failure"},
 "completedAt":{"fieldId":"Task.completedAt","fieldType":"datetime","after":"2026-03-04T10:00:00Z"},
 "isCrmRoot":{"fieldId":"Task.isCrmRoot","fieldType":"boolean","after":true},
 "rollUpDueDate":{"fieldId":"Task.rollUpDueDate","fieldType":"boolean","after":true},
 "workflowStatus":{"fieldId":"Task.workflowStatus","fieldType":"enum","after":"approval"},
 "updatedAt":{"fieldId":"Task.updatedAt","fieldType":"datetime","after":"2026-03-04T10:00:00Z"},
 "updatedBy":{"fieldId":"Task.updatedBy","fieldType":"relation","after":{"objectKey":"User","id":"%[2]s"}},
 "stageId":{"fieldId":"Task.stageId","fieldType":"short_text","after":"%[3]s"},
 "boardId":{"fieldId":"Task.boardId","fieldType":"short_text","after":"%[4]s"},
 "typeId":{"fieldId":"Task.typeId","fieldType":"short_text","after":"custom"},
 "name":{"fieldId":"%[5]s","fieldType":"short_text","after":"unverified"}
 }},
 "mp_record_feed/3":{"sequence":3,"event_type":"record.update","record_id":"%[1]s","author_id":"%[2]s","object_id":"Task",
 "created_at":"2026-03-06T00:00:00Z","changes":{
 "completed":{"fieldId":"Task.completed","fieldType":"boolean","before":true,"after":false},
 "taskOutcome":{"fieldId":"Task.taskOutcome","fieldType":"enum","before":"failure","after":"open"}
 }},
 "mp_record_feed/4":{"sequence":4,"event_type":"record.update","record_id":"%[1]s","author_id":"%[2]s","object_id":"Task",
 "created_at":"2026-03-07T00:00:00Z","changes":{
 "taskOutcome":{"fieldId":"Task.taskOutcome","fieldType":"enum","before":"open","after":"failure"}
 }}}`, task.ID, p.SubjectID, stage, board, records.NewID())),
	}}
	if err := transfer.PrepareTaskSettings(plan); err != nil {
		t.Fatal(err)
	}
	if err := repo.run(ctx, p, func(tx *recordTx) error { return tx.restoreCollaboration(plan) }); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(plan.Warnings, []string{"legacy_task_settings", "legacy_history_identity"}) {
		t.Fatal(plan.Warnings)
	}
	var stored bool
	err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM `+recordChanges+`
 WHERE record_id=$1 AND values_after->'columns'->>'importedWorkflowStatus'='approval'
 AND values_after->'columns'->>'isCrmRoot'='true'
 AND values_after->'columns'->>'importedRollUpDueDate'='true'
 AND values_after->'columns'->>'completedAt'='2026-03-04T10:00:00Z'
 AND values_after->'links'->'board' IS NOT NULL AND values_after->'links'->'taskType' IS NOT NULL
 AND values_after->'columns'->>'name' IS NULL)`, task.ID).Scan(&stored)
	if err != nil || !stored {
		t.Fatal(stored, err)
	}
	h, err := repo.History(ctx, p, records.Ref{Object: "Task", ID: task.ID}, records.HistoryQuery{Field: "status", Action: "update"})
	if err != nil || len(h.Items) != 3 || h.Items[2].After["status"] != "cancelled" || h.Items[2].After["updatedById"] != p.SubjectID {
		t.Fatal(h, err)
	}
	if h.Items[1].Before["status"] != "cancelled" || h.Items[1].After["status"] != "open" ||
		h.Items[0].Before["status"] != "open" || h.Items[0].After["status"] != "cancelled" {
		t.Fatal("task outcome lost in history", h)
	}
	if h.Items[2].After["completedAt"] != "2026-03-04T10:00:00Z" || h.Items[2].After["isCrmRoot"] != true ||
		h.Items[2].After["importedWorkflowStatus"] != "approval" || h.Items[2].After["importedRollUpDueDate"] != true {
		t.Fatal("missing visible task history", h.Items[2].After)
	}
	for _, key := range []string{"importedCompletedAt", "importedCrmRoot", "name", "outcome"} {
		if _, ok := h.Items[2].After[key]; ok {
			t.Fatal("duplicate or unverified history", key)
		}
	}
}
