package postgres

import (
	"errors"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestAdministratorRequiresAnotherActiveHuman(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	accounts := repo.service.Accounts()
	if err := repo.service.SessionRepository().Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}
	other := discussionMember(t, repo, admin, "second@example.com")
	grant := func(actor iam.Principal) iam.AdministratorGrant {
		t.Helper()
		current, err := repo.AdministratorGrant(ctx, actor, actor.SubjectID)
		if err != nil || !current.Administrator {
			t.Fatal("missing administrator grant", err)
		}
		return current
	}
	issue, err := accounts.IssueRecordKey(ctx, admin, "Integration", []string{iam.RecordReadScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, issue.Token)
	if err != nil {
		t.Fatal(err)
	}
	promote := grant(admin)
	if err := repo.SetAdministrator(ctx, admin, api.SubjectID, promote); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("cannot promote an API account", err)
	}
	if err := repo.SetAdministrator(ctx, api, other.SubjectID, promote); !errors.Is(err, access.ErrForbidden) {
		t.Fatal("an API principal cannot manage administrators", err)
	}
	if err := repo.SetAdministrator(ctx, admin, other.SubjectID, promote); err != nil {
		t.Fatal(err)
	}
	if err := accounts.SetAccountBlocked(ctx, admin, other.SubjectID, true); err != nil {
		t.Fatal(err)
	}
	demote := grant(admin)
	demote.Administrator = false
	if err := repo.SetAdministrator(ctx, admin, admin.SubjectID, demote); !errors.Is(err, iam.ErrLastAdministrator) {
		t.Fatal("blocked administrator counted as active", err)
	}
	if err := accounts.SetAccountBlocked(ctx, admin, other.SubjectID, false); err != nil {
		t.Fatal(err)
	}
	demote = grant(admin)
	demote.Administrator = false
	done := make(chan error, 2)
	for _, actor := range []iam.Principal{admin, other} {
		go func() { done <- repo.SetAdministrator(ctx, actor, actor.SubjectID, demote) }()
	}
	first, second := <-done, <-done
	if first != nil {
		first, second = second, first
	}
	if first != nil || !errors.Is(second, records.ErrConflict) {
		t.Fatal("concurrent demotions", first, second)
	}
	active, err := accounts.IsAdministrator(ctx, admin)
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := accounts.IsAdministrator(ctx, other); err != nil || ok == active {
		t.Fatal("expected exactly one active administrator", active, ok, err)
	}
}

func setTestAdministrator(t *testing.T, r *aclFixture, admin, other iam.Principal, enabled bool) {
	t.Helper()
	grant, err := r.AdministratorGrant(t.Context(), admin, other.SubjectID)
	if err != nil {
		t.Fatal(err)
	}
	grant.Administrator = enabled
	if err = r.SetAdministrator(t.Context(), admin, other.SubjectID, grant); err != nil {
		t.Fatal(err)
	}
}

func TestAdministratorRemovalRechecksTaskAccess(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	other := discussionMember(t, r, admin, "worker@example.com")
	assign := func(want any) {
		t.Helper()
		setTestAdministrator(t, r, admin, other, true)
		task := fCreate(t, r, admin, "Task", map[string]any{"name": "Delivery", "assigneeId": other.SubjectID})
		setTestAdministrator(t, r, admin, other, false)
		saved, err := r.Get(ctx, admin, "Task", task.ID)
		if err != nil || saved.Values["assigneeId"] != want {
			t.Fatal("unexpected assignment after administrator removal", saved.Values["assigneeId"], want, err)
		}
	}
	assign(nil)
	type values = map[string]any
	role := fCreate(t, r, admin, "Role", values{"key": "dispatch", "name": "Dispatch"})
	group := fCreate(t, r, admin, "Group", values{"name": "Dispatch team", "roles": []any{values{"id": role.ID}}})
	if err := r.publishACL(ctx, admin, "Task", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	for _, link := range []struct {
		object string
		id     string
		add    bool
		want   bool
	}{{"Role", role.ID, true, true}, {"Group", group.ID, true, true}, {"Role", role.ID, false, true}, {"Group", group.ID, false, false}} {
		current, err := r.Get(ctx, admin, "User", other.SubjectID)
		if err != nil {
			t.Fatal(err)
		}
		ref := records.Ref{Object: "User", ID: other.SubjectID}
		field := map[string]string{"Role": "roles", "Group": "groups"}[link.object]
		edits := []records.MembershipEdit{{Anchor: ref, Field: field, Target: records.Ref{Object: link.object, ID: link.id}, Add: link.add}}
		if _, err = r.ApplyMembership(ctx, other, ref, current.Version, edits); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("user must not change own memberships", err)
		}
		if _, err = r.CheckMembership(ctx, admin, ref, current.Version, edits); err != nil {
			t.Fatal("preview", err)
		}
		saved, err := r.ApplyMembership(ctx, admin, ref, current.Version, edits)
		if err != nil || saved.Version <= current.Version {
			t.Fatal("committed User projection", err)
		}
		if _, err = r.ApplyMembership(ctx, admin, ref, current.Version, edits); !errors.Is(err, records.ErrVersionConflict) {
			t.Fatal("stale membership accepted", err)
		}
		_, err = r.Query(ctx, other, "Task", records.Query{Limit: 1, Fields: []string{"name"}})
		if link.want && err != nil || !link.want && !errors.Is(err, records.ErrForbidden) {
			t.Fatal("unexpected employee access after membership change", link, err)
		}
		if link.object == "Role" && !link.add {
			assign(other.SubjectID)
		}
	}
}

func TestAdministratorUserCardMembershipReplay(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	member := discussionMember(t, r, admin, "jordan@example.com")
	first := fCreate(t, r, admin, "Role", map[string]any{"key": "analyst", "name": "Analyst"})
	before, err := r.Get(ctx, admin, "User", member.SubjectID)
	if err != nil {
		t.Fatal(err)
	}
	path := "/records/User/" + member.SubjectID + "/relations/roles/delta"
	body := fmt.Sprintf(`{"version":%d,"add":[{"object":"Role","id":%q},{"object":"Role","id":%q}],"remove":[]}`, before.Version, first.ID, metadata.GeneralRoleID)
	route, _ := recordhttp.Match(path)
	h := recordhttp.Handler{Repository: r, Snapshot: r.snapshot}
	submit := func(key string) error {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, "POST", path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", key)
		result, err := h.Execute(httptest.NewRecorder(), req, admin, route)
		if err == nil && result.Status != 200 {
			t.Fatal("membership response", result.Status)
		}
		return err
	}
	key := records.NewID()
	for range 2 {
		if err := submit(key); err != nil {
			t.Fatal(err)
		}
	}
	if err := submit(records.NewID()); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("stale membership accepted", err)
	}
	after, err := r.Get(ctx, admin, "User", member.SubjectID)
	if err != nil || after.Version != before.Version+1 {
		t.Fatal("expected a single atomic delta on both role owners", err)
	}
	roles := map[string]bool{}
	for _, role := range after.Values["roles"].([]any) {
		roles[role.(map[string]any)["id"].(string)] = true
	}
	if len(roles) != 2 || !roles[first.ID] || !roles[metadata.GeneralRoleID] {
		t.Fatal("expected both direct roles", roles)
	}
}

func TestAdministratorDemotionWithdrawsIssuedApprovals(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	other := discussionMember(t, r, admin, "second@example.com")
	accounts := r.service.Accounts()
	setTestAdministrator(t, r, admin, other, true)
	invite, err := accounts.IssueInvitation(ctx, other, "new.account", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	reset, _, err := accounts.IssuePasswordReset(ctx, other, admin.SubjectID)
	if err != nil {
		t.Fatal(err)
	}
	setTestAdministrator(t, r, admin, other, false)
	setTestAdministrator(t, r, admin, other, true)
	if _, err = accounts.InvitationTarget(ctx, invite); !errors.Is(err, iam.ErrInvalidInvitation) {
		t.Fatal("invitation survived revocation", err)
	}
	if err = accounts.ResetPassword(ctx, reset, "changed test password"); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("password reset survived revocation", err)
	}
}
