package postgres

import (
	"errors"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestTrashSummaryFollowsReadScope(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{}`)},
		"definition/objects/Memo.json": {Data: []byte(`{}`)},
	})
	if _, err := r.service.OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	check := func(actor iam.Principal, want ...records.TrashCount) {
		t.Helper()
		got, err := r.TrashSummary(ctx, actor)
		if err != nil || got.Items == nil || !slices.Equal(got.Items, want) {
			t.Fatalf("trash summary = %v, want %v: %v", got, want, err)
		}
		for _, group := range got.Items {
			rows, err := r.ListTrash(ctx, actor, group.Object, records.ListOptions{Limit: 10})
			if err != nil || int64(len(rows)) != group.Total {
				t.Fatalf("%s list and summary differ: %d != %d, %v", group.Object, len(rows), group.Total, err)
			}
		}
	}
	check(admin)
	reader := discussionMember(t, r, admin, "reader@example.com")
	role := fCreate(t, r, admin, "Role", map[string]any{"key": "reader", "name": "Reader", "users": []any{map[string]any{"id": reader.SubjectID}}})
	for object, grants := range map[string][]records.RoleGrant{
		"Task": {{RoleID: role.ID, Action: "read", Scope: "all"}},
		"Note": {{RoleID: role.ID, Action: "create", Scope: "all"}, {RoleID: role.ID, Action: "read", Scope: "own"}},
		"Memo": {},
	} {
		if err := r.publishACL(ctx, admin, object, records.ObjectACL{OwnerField: "createdBy", Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	discard := func(actor iam.Principal, object string, values map[string]any) records.Row {
		t.Helper()
		row := fCreate(t, r, actor, object, values)
		if err := r.Delete(ctx, admin, object, row.ID, row.Version); err != nil {
			t.Fatal(err)
		}
		return row
	}
	list := fCreate(t, r, admin, "TaskList", map[string]any{"name": "Private", "private": true})
	discard(admin, "Task", map[string]any{"name": "Private task", "listId": list.ID})
	discard(admin, "Note", map[string]any{"name": "Other owner"})
	discard(admin, "Memo", map[string]any{"name": "Unreadable"})
	check(reader)
	fCreate(t, r, reader, "Note", map[string]any{"name": "Active"})
	own := discard(reader, "Note", map[string]any{"name": "My note"})
	discard(admin, "Task", map[string]any{"name": "Public task"})
	check(admin, records.TrashCount{Object: "Memo", Total: 1}, records.TrashCount{Object: "Note", Total: 2}, records.TrashCount{Object: "Task", Total: 2})
	check(reader, records.TrashCount{Object: "Note", Total: 1}, records.TrashCount{Object: "Task", Total: 1})
	if _, err := r.Restore(ctx, admin, "Note", own.ID, own.Version+1); err != nil {
		t.Fatal(err)
	}
	check(reader, records.TrashCount{Object: "Task", Total: 1})
	r.publishAdminPolicy(t, "tasks", `{"reader":{"read":null}}`)
	check(reader)
	if _, err := r.TrashSummary(ctx, iam.Principal{SubjectID: admin.SubjectID, KeyID: records.NewID()}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("integration read browser trash summary", err)
	}
}
