package postgres

import (
	"errors"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	"mpcrm/internal/iam"
)

func TestPrivateTaskListMembership(t *testing.T) {
	t.Run("api", func(t *testing.T) { checkPrivateTaskList(t, true) })
	t.Run("browser", func(t *testing.T) { checkPrivateTaskList(t, false) })
}

func checkPrivateTaskList(t *testing.T, createdByAPI bool) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	if _, err := r.service.OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	accounts := r.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Automation", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	human := discussionMember(t, r, admin, "owner@example.com")
	member := discussionMember(t, r, admin, "member@example.com")
	type values = map[string]any
	role := fCreate(t, r, admin, "Role", values{"key": "planner", "name": "Planner", "users": []any{
		values{"id": api.SubjectID}, values{"id": human.SubjectID}, values{"id": member.SubjectID},
	}})
	for _, object := range []string{"TaskList", "Task", "TaskBoard", "TaskStage", "User"} {
		acl := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}
		if object != "User" {
			for _, action := range []string{"create", "update", "relate", "delete"} {
				acl.Grants = append(acl.Grants, records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"})
			}
		}
		if err := r.publishACL(ctx, admin, object, acl); err != nil {
			t.Fatal(object, err)
		}
	}
	shared := fCreate(t, r, admin, "TaskList", values{"name": "Shared"})
	public := fCreate(t, r, admin, "Task", values{"name": "Public", "listId": shared.ID})
	owner, outsider := human, api
	if createdByAPI {
		owner, outsider = api, human
	}
	list := fCreate(t, r, owner, "TaskList", values{"name": "Private", "private": true})
	task := fCreate(t, r, owner, "Task", values{
		"name": "Confidential", "listId": list.ID, "predecessors": []any{values{"id": public.ID}},
	})
	discarded := fCreate(t, r, owner, "Task", values{"name": "Cancelled", "listId": list.ID})
	if err := r.Delete(ctx, owner, "Task", discarded.ID, discarded.Version); err != nil {
		t.Fatal(err)
	}
	check := func(actor iam.Principal, visible bool) {
		t.Helper()
		privateCount := 0
		if visible {
			privateCount = 1
		}
		total := 1 + privateCount // The shared list stays visible throughout.
		for object, n := range map[string]int{"TaskList": total, "TaskBoard": total, "TaskStage": 4 * total} {
			page, err := r.Query(ctx, actor, object, records.Query{Limit: 10})
			if err != nil || len(page.Items) != n {
				t.Fatalf("%s: got %d, want %d: %v", object, len(page.Items), n, err)
			}
		}
		for object, id := range map[string]string{"TaskList": list.ID, "Task": task.ID} {
			row, err := r.Get(ctx, actor, object, id)
			if visible && (err != nil || row.ID != id) || !visible && !errors.Is(err, records.ErrNotFound) {
				t.Fatalf("%s visible=%t: %v", object, visible, err)
			}
		}
		row, err := r.Get(ctx, actor, "Task", public.ID)
		links, ok := row.Values["successors"].([]any)
		if err != nil || !ok || len(links) != privateCount || visible && links[0].(values)["id"] != task.ID {
			t.Fatalf("related task visible=%t: %v, %v", visible, links, err)
		}
		if actor.KeyID != "" {
			return
		}
		trash, err := r.TrashSummary(ctx, actor)
		if err != nil || len(trash.Items) != privateCount || visible && trash.Items[0] != (records.TrashCount{Object: "Task", Total: 1}) {
			t.Fatalf("trash visible=%t: %+v, %v", visible, trash, err)
		}
		page, err := r.TaskWorkspace(ctx, actor, tasks.Query{Scope: "all", IncludeTotal: true})
		if err != nil || page.Total == nil || *page.Total != int64(total) || len(page.Items) != total {
			t.Fatalf("workspace visible=%t: %+v, %v", visible, page, err)
		}
		found, err := r.Search(ctx, actor, records.Search{Search: "Confidential"})
		if err != nil || len(found.Items) != privateCount || visible && found.Items[0].Row.ID != task.ID {
			t.Fatalf("search visible=%t: %+v, %v", visible, found, err)
		}
	}
	check(owner, true)
	check(admin, false)
	check(member, false)
	check(outsider, false)
	for _, grant := range []bool{true, false} {
		members := []any{}
		if grant {
			members = append(members, values{"id": member.SubjectID}, values{"id": admin.SubjectID})
		}
		updated, err := r.Update(ctx, owner, "TaskList", list.ID, records.Change{Version: list.Version, Values: values{"members": members}})
		if err != nil {
			t.Fatal(err)
		}
		list = updated
		check(admin, grant)
		check(member, grant)
		check(outsider, false)
		check(owner, true)
		if grant {
			// Membership alone cannot replace a role's read grant.
			user := records.Ref{Object: "User", ID: member.SubjectID}
			removed, err := r.ChangeLink(ctx, admin, "Role", role.ID, "users", user, false, role.Version)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := r.Get(ctx, member, "Task", task.ID); !errors.Is(err, records.ErrForbidden) {
				t.Fatalf("member without a role: %v", err)
			}
			if _, err := r.ChangeLink(ctx, admin, "Role", role.ID, "users", user, true, removed.Version); err != nil {
				t.Fatal(err)
			}
			check(member, true)
		}
	}
	// A previously opened card must stop reporting even version conflicts.
	draft := records.Node{Object: "TaskList", ID: list.ID, Version: list.Version - 1, Values: values{"name": "Revision"}}
	if conflicts, err := r.InspectDraft(ctx, admin, draft, nil); !errors.Is(err, records.ErrNotFound) || len(conflicts) != 0 {
		t.Fatalf("revoked list draft: %v, %v", conflicts, err)
	}
}
