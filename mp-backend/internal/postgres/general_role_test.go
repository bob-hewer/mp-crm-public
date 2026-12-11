package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestGeneralRoleSurvivesStartupAndCannotBeDeleted(t *testing.T) {
	repo, pool, p := recordFixture(t, nil)
	ctx := t.Context()
	const id = metadata.GeneralRoleID
	role, err := repo.Get(ctx, p, "Role", id)
	if err != nil || role.Values["name"] != "General" {
		t.Fatal("missing factory General role", role, err)
	}
	if err := repo.Delete(ctx, p, "Role", id, role.Version); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("deleted General", err)
	}
	if _, err := repo.Update(ctx, p, "Role", id, records.Change{Version: role.Version, Values: map[string]any{"name": "Everyone"}}); err != nil {
		t.Fatal(err)
	}
	db := &Service{sessionPool: pool}
	if err := db.PublishCatalog(ctx, repo.snapshot(), false); err != nil {
		t.Fatal("startup rejected changed display name", err)
	}
	if _, err := pool.Exec(ctx, "UPDATE "+lifecycle+" SET deleted_at=now() WHERE id=$1", id); err != nil {
		t.Fatal(err)
	}
	if err := db.PublishCatalog(ctx, repo.snapshot(), false); err == nil {
		t.Fatal("startup accepted lost General role")
	}
}
func TestDirectAndInheritedRolesPreserveAdministratorRecordAccess(t *testing.T) {
	repo, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	ctx := t.Context()
	values := func(id string) []any { return []any{map[string]any{"id": id}} }
	role, err := repo.Create(ctx, p, "Role", records.Change{Values: map[string]any{"name": "Reader"}})
	if err != nil {
		t.Fatal(err)
	}
	_, err = repo.Create(ctx, p, "Group", records.Change{Values: map[string]any{"name": "Team", "users": values(p.SubjectID), "roles": values(role.ID)}})
	if err != nil {
		t.Fatal(err)
	}
	existing, err := repo.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": "before"}})
	if err != nil {
		t.Fatal("group-only membership restricted administrator", err)
	}
	if err := repo.publishACL(ctx, p, "Note", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all", Fields: []string{}}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "INSERT INTO "+edgeTable("Role", "users")+" (id,source_id,target_id) VALUES(pg_catalog.gen_random_uuid(),$1,$2)", role.ID, p.SubjectID); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": "ungranted"}}); err != nil {
		t.Fatal("direct role restricted administrator creation", err)
	}
	row, err := repo.Get(ctx, p, "Note", existing.ID)
	if err != nil || row.Values["name"] != "before" {
		t.Fatal("direct role restricted administrator projection", row, err)
	}
	if _, err := pool.Exec(ctx, "UPDATE "+lifecycle+" SET deleted_at=now() WHERE id=$1", role.ID); err != nil {
		t.Fatal(err)
	}
	row, err = repo.Get(ctx, p, "Note", existing.ID)
	if err != nil || row.Values["name"] != "before" {
		t.Fatal("deleted direct role still restricted administrator", row, err)
	}
}

func TestGeneralRoleUpgradeRejectsAnExistingIdentity(t *testing.T) {
	repo, pool, p := recordFixture(t, nil)
	ctx := t.Context()
	// The old release has no seed marker. Reuse an occupied UUID to exercise
	// the upgrade collision without allowing the installer to adopt its row.
	if _, err := pool.Exec(ctx, "ALTER TABLE "+accountRegistration+" DROP COLUMN general_role_installed"); err != nil {
		t.Fatal(err)
	}
	role, err := repo.Get(ctx, p, "Role", metadata.GeneralRoleID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = repo.Update(ctx, p, "Role", role.ID, records.Change{Version: role.Version, Values: map[string]any{"name": "Customer data"}}); err != nil {
		t.Fatal(err)
	}
	if err = (&Service{sessionPool: pool}).PublishCatalog(ctx, repo.snapshot(), false); err == nil {
		t.Fatal("installer claimed reserved UUID already used by another record")
	}
	kept, err := repo.Get(ctx, p, "Role", role.ID)
	if err != nil || kept.Values["name"] != "Customer data" {
		t.Fatal("collision modified existing data", kept, err)
	}
}

func TestGeneralMustBeAssignedAndOnlyDeletesOwnedRows(t *testing.T) {
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	ctx := t.Context()
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, p, "writer", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.List(ctx, api, "Note", 10, 0); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("unassigned API user inherited General", err)
	}
	foreign, err := repo.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": "administrator's"}})
	if err != nil {
		t.Fatal(err)
	}
	general, err := repo.Get(ctx, p, "Role", metadata.GeneralRoleID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.ChangeLink(ctx, p, "Role", general.ID, "users", records.Ref{Object: "User", ID: api.SubjectID}, true, general.Version); err != nil {
		t.Fatal(err)
	}
	own, err := repo.Create(ctx, api, "Note", records.Change{Values: map[string]any{"name": "mine"}})
	if err != nil {
		t.Fatal("assigned General cannot create", err)
	}
	if err := repo.Delete(ctx, api, "Note", foreign.ID, foreign.Version); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("General deleted another user's record", err)
	}
	if err := repo.Delete(ctx, api, "Note", own.ID, own.Version); err != nil {
		t.Fatal("General cannot delete own record", err)
	}
}
