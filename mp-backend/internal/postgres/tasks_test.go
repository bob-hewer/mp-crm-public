package postgres

import (
	"errors"
	"testing"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestTaskGraphChecksAllMutations(t *testing.T) {
	repo, _, p := recordFixture(t, nil)
	ctx := t.Context()
	schema, err := repo.RecordSchema(ctx, p, "Task")
	if err != nil || schema.Fields["assignee"].Relation == "" || schema.Fields["start"].Type != "datetime" {
		t.Fatal(schema, err)
	}
	a := fCreate(t, repo, p, "Task", map[string]any{"name": "Book hall", "start": "2026-03-01T10:00:00Z", "end": "2026-03-01T11:00:00Z"})
	if a.Values["status"] != "open" {
		t.Fatalf("default status %+v", a)
	}
	b := fCreate(t, repo, p, "Task", map[string]any{"name": "Deliver", "start": "2026-03-01T11:00:00Z", "end": "2026-03-01T12:00:00Z", "predecessors": []any{map[string]any{"id": a.ID}}})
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
	role := fCreate(t, repo.RecordRepository, p, "Role", map[string]any{"key": "seller", "name": "Seller", "users": []any{map[string]any{"id": actor.SubjectID}}})
	for _, obj := range []string{"Task", "TaskList"} {
		if err := repo.publishACL(ctx, p, obj, records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "all"}}}); err != nil {
			t.Fatal(err)
		}
	}
	list := fCreate(t, repo.RecordRepository, p, "TaskList", map[string]any{"name": "Private", "private": true})
	task := fCreate(t, repo.RecordRepository, p, "Task", map[string]any{"name": "Secret", "listId": list.ID})
	for obj, id := range map[string]string{"Task": task.ID, "TaskList": list.ID} {
		if _, err := repo.Get(ctx, actor, obj, id); !errors.Is(err, records.ErrNotFound) {
			t.Fatalf("%s exposed: %v", obj, err)
		}
		if _, err := repo.Update(ctx, actor, obj, id, records.Change{Version: 1, Values: map[string]any{"name": "changed"}}); err == nil {
			t.Fatal("private edit", obj)
		}
	}
	if _, err := repo.Update(ctx, p, "TaskList", list.ID, records.Change{Version: list.Version, Values: map[string]any{"members": []any{map[string]any{"id": actor.SubjectID}}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Get(ctx, actor, "Task", task.ID); err != nil {
		t.Fatal(err)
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
