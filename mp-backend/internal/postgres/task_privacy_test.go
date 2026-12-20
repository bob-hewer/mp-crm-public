package postgres

import (
	"errors"
	"slices"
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
	setSharing := func(enabled bool) {
		t.Helper()
		updated, err := r.Update(ctx, owner, "TaskList", list.ID, records.Change{Version: list.Version, Values: values{"sharingEnabled": enabled}})
		if err != nil || updated.Values["sharingEnabled"] != enabled || updated.Values["private"] != true {
			t.Fatal("sharing changed the category or did not persist", updated.Values, err)
		}
		list = updated
		check(owner, true)
	}
	setSharing(true)
	check(member, false)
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
			picker := records.Query{CandidateField: "assignee", Limit: 10, Source: &records.QuerySource{Object: "Task", ID: task.ID}}
			page, err := r.Query(ctx, admin, "User", picker)
			if err != nil || len(page.Items) == 0 {
				t.Fatal("invitee task assignees", page, err)
			}
			for _, candidate := range page.Items {
				if candidate.ID != admin.SubjectID && candidate.ID != owner.SubjectID {
					t.Fatal("assignment exposed another invitee", candidate)
				}
			}
			for _, guest := range []iam.Principal{member, admin} {
				card, err := r.Get(ctx, guest, "TaskList", list.ID)
				if err != nil {
					t.Fatal(err)
				}
				if _, seen := card.Values["members"]; seen {
					t.Fatal("personal membership disclosed to invitee", card.Values)
				}
				page, err := r.Query(ctx, guest, "TaskList", records.Query{Limit: 10, FilterText: `members has "` + member.SubjectID + `"`})
				if err != nil || len(page.Items) != 0 {
					t.Fatal("membership filter exposed invitee", page.Items, err)
				}
				caps, err := r.Capabilities(ctx, guest, "TaskList", []string{list.ID}, false)
				if err != nil || len(caps.Items) != 1 || !slices.Equal(caps.Items[0].Actions, []string{"read"}) {
					t.Fatal("invitee actions", caps, err)
				}
				if _, err := r.Update(ctx, guest, "TaskList", list.ID, records.Change{Version: list.Version, Values: values{"name": "Changed"}}); !errors.Is(err, records.ErrNotFound) && !errors.Is(err, records.ErrForbidden) {
					t.Fatal("invitee edit", err)
				}
				if _, err := r.ChangeLink(ctx, guest, "TaskList", list.ID, "members", records.Ref{Object: "User", ID: member.SubjectID}, false, list.Version); !errors.Is(err, records.ErrNotFound) && !errors.Is(err, records.ErrForbidden) {
					t.Fatal("invitee membership edit", err)
				}
				if err := r.Delete(ctx, guest, "TaskList", list.ID, list.Version); !errors.Is(err, records.ErrNotFound) && !errors.Is(err, records.ErrForbidden) {
					t.Fatal("invitee delete", err)
				}
			}
			setSharing(false)
			check(admin, false)
			check(member, false)
			setSharing(true)
			check(admin, true)
			check(member, true)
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

func TestSharedTaskListSelection(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	owner := discussionMember(t, r, admin, "owner@example.com")
	type values = map[string]any
	role := fCreate(t, r, admin, "Role", values{"key": "planner", "name": "Planner", "users": []any{values{"id": owner.SubjectID}}})
	for _, object := range []string{"TaskList", "Task", "TaskBoard", "TaskStage", "User"} {
		acl := records.ObjectACL{}
		for _, action := range []string{"create", "read", "update", "relate", "assign"} {
			if object != "User" || action == "read" {
				acl.Grants = append(acl.Grants, records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"})
			}
		}
		if err := r.publishACL(ctx, admin, object, acl); err != nil {
			t.Fatal(object, err)
		}
	}
	list := fCreate(t, r, owner, "TaskList", values{"name": "Team", "private": false})
	task := fCreate(t, r, owner, "Task", values{"name": "Delivery", "listId": list.ID})
	check := func(visible bool) {
		t.Helper()
		count := 0
		if visible {
			count = 1
		}
		for object, n := range map[string]int{"TaskList": count, "Task": count, "TaskBoard": count, "TaskStage": 4 * count} {
			page, err := r.Query(ctx, admin, object, records.Query{Limit: 10})
			if err != nil || len(page.Items) != n {
				t.Fatalf("%s: got %d want %d: %v", object, len(page.Items), n, err)
			}
		}
		_, err := r.Get(ctx, admin, "Task", task.ID)
		if visible && err != nil || !visible && !errors.Is(err, records.ErrNotFound) {
			t.Fatalf("task visible=%t: %v", visible, err)
		}
		page, err := r.TaskWorkspace(ctx, admin, tasks.Query{Scope: "all", IncludeTotal: true})
		if err != nil || page.Total == nil || *page.Total != int64(count) || len(page.Items) != count {
			t.Fatalf("workspace visible=%t: %+v, %v", visible, page, err)
		}
	}
	check(true)
	for _, members := range [][]any{{values{"id": owner.SubjectID}}, {}} {
		updated, err := r.Update(ctx, owner, "TaskList", list.ID, records.Change{Version: list.Version, Values: values{"members": members}})
		if err != nil {
			t.Fatal(err)
		}
		list = updated
		if list.Values["private"] != false || list.Values["createdById"] != owner.SubjectID {
			t.Fatal("ownership or category changed", list.Values)
		}
		check(len(members) == 0)
		if len(members) != 0 {
			_, err := r.Update(ctx, owner, "Task", task.ID, records.Change{Version: task.Version, Values: values{"assigneeId": admin.SubjectID}})
			var issue *records.FieldError
			if !errors.As(err, &issue) || issue.Code != "task_assignment" {
				t.Fatal("assignment to an excluded user", err)
			}
		}
	}
}
