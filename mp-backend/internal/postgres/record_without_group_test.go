package postgres

import (
	"errors"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestCreatorAndAssigneeWithoutGroupsCanReadGroupScopedRecords(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(`{"fields":{"reviewer":{"type":"relation"},"teams":{"type":"relation_many"}},"relations":{"reviewer":{"targets":["User"]},"teams":{"targets":["Group"]}}}`)}})
	accounts := (&Service{sessionPool: pool}).Accounts()
	newReviewer := func(login string) iam.Principal {
		t.Helper()
		invite, err := accounts.IssueInvitation(ctx, admin, login, time.Now().Add(time.Hour))
		if err != nil {
			t.Fatal(err)
		}
		if err = iam.NewRegistration(accounts).Register(ctx, login, "ordinary test password", &invite); err != nil {
			t.Fatal(err)
		}
		id, _, err := accounts.Credential(ctx, login)
		if err != nil {
			t.Fatal(err)
		}
		return iam.Principal{SubjectID: id}
	}
	creator, reviewer := newReviewer("author@example.com"), newReviewer("reviewer")
	role, err := repo.Create(ctx, admin, "Role", records.Change{Values: map[string]any{"key": "reviewer", "name": "Reviewer", "users": []any{map[string]any{"id": creator.SubjectID}, map[string]any{"id": reviewer.SubjectID}}}})
	if err != nil {
		t.Fatal(err)
	}
	policy := records.ObjectACL{OwnerField: "reviewer", Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "create", Scope: "group"}, {RoleID: role.ID, Action: "read", Scope: "group"},
	}}
	if err = repo.publishACL(ctx, admin, "Proposal", policy); err != nil {
		t.Fatal(err)
	}
	row, err := repo.Create(ctx, creator, "Proposal", records.Change{Values: map[string]any{"name": "Private proposal"}})
	if err != nil {
		t.Fatalf("group-less author could not save an unassigned record: %v", err)
	}
	checkRead := func(user iam.Principal, want bool) {
		t.Helper()
		got, e := repo.Get(ctx, user, "Proposal", row.ID)
		if (want && (e != nil || got.Values["name"] != "Private proposal")) || (!want && !errors.Is(e, records.ErrNotFound)) {
			t.Fatalf("detail for %s: got %v, %v, want visible=%t", user.SubjectID, got, e, want)
		}
		page, e := repo.List(ctx, user, "Proposal", records.ListOptions{Limit: 10})
		if e != nil || (want && (len(page) != 1 || page[0].ID != row.ID)) || (!want && len(page) != 0) {
			t.Fatalf("list for %s: got %v, %v, want visible=%t", user.SubjectID, page, e, want)
		}
	}
	checkRead(creator, true)
	checkRead(reviewer, false)
	// Author and assignee are independent. Changing the assignee does not
	// remove the immutable creator's ownership of the same record.
	if _, err := repo.Update(ctx, admin, "Proposal", row.ID, records.Change{Version: row.Version, Values: map[string]any{"reviewerId": reviewer.SubjectID}}); err != nil {
		t.Fatal(err)
	}
	checkRead(creator, true)
	checkRead(reviewer, true)
	// Without a configured assignee relation, the immutable audit author still
	// provides ownership. Other User links must not count as assignees.
	policy.OwnerField = ""
	policy.Grants = []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "own"}}
	if err = repo.publishACL(ctx, admin, "Proposal", policy); err != nil {
		t.Fatal(err)
	}
	checkRead(creator, true)
	checkRead(reviewer, false)
}
