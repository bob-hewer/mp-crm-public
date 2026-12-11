package postgres

import (
	"errors"
	"fmt"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/resources"
)

func TestResourceGrantsUseLiveHumanAndPublishedMemberships(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, nil)
	accounts := repo.service.Accounts()
	invite, err := accounts.IssueInvitation(ctx, admin, "files.member", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err := iam.NewRegistration(accounts).Register(ctx, "files.member", "a fixture-only password", &invite); err != nil {
		t.Fatal(err)
	}
	id, _, err := accounts.Credential(ctx, "files.member")
	if err != nil {
		t.Fatal(err)
	}
	human := iam.Principal{SubjectID: id}
	check := func(p iam.Principal, name, action string, want bool, wantErr error) {
		t.Helper()
		ok, err := repo.CanAccessResource(ctx, p, "files", name, action)
		if ok != want || !errors.Is(err, wantErr) {
			t.Fatalf("files/%s %s access = %t, %v; want %t, %v", name, action, ok, err, want, wantErr)
		}
	}
	for _, name := range []string{"files", "backups", "logs"} {
		for _, action := range []string{"create", "read", "delete"} {
			check(admin, name, action, true, nil)
			check(human, name, action, false, nil)
		}
		check(admin, name, "update", false, nil)
	}
	check(admin, "missing", "read", false, nil)
	check(iam.Principal{SubjectID: iam.SystemUserID}, "files", "read", false, iam.ErrInvalidCredential)
	check(iam.Principal{SubjectID: records.NewID()}, "files", "read", false, iam.ErrInvalidCredential)
	general, err := repo.Get(ctx, admin, "Role", metadata.GeneralRoleID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = repo.ChangeLink(ctx, admin, "Role", general.ID, "users", records.Ref{Object: "User", ID: id}, true, general.Version); err != nil {
		t.Fatal(err)
	}
	check(human, "files", "create", true, nil)
	check(human, "files", "read", true, nil)
	check(human, "files", "delete", false, nil)
	check(human, "logs", "read", false, nil)
	check(human, "backups", "read", false, nil)
	role, err := repo.Create(ctx, admin, "Role", records.Change{Values: map[string]any{"name": "Storage operations", "key": "storage_operations"}})
	if err != nil {
		t.Fatal(err)
	}
	group, err := repo.Create(ctx, admin, "Group", records.Change{Values: map[string]any{"name": "Storage operators", "users": []any{map[string]any{"id": id}}, "roles": []any{map[string]any{"id": role.ID}}}})
	if err != nil {
		t.Fatal(err)
	}
	candidate := func(roleKey string, keys metadata.RoleKeys) *metadata.Catalog {
		t.Helper()
		files := fstest.MapFS{}
		for name, op := range map[string]string{"files": "delete", "logs": "read"} {
			files["acl/files/"+name+".json"] = &fstest.MapFile{Data: []byte(fmt.Sprintf(`{%q:{%q:{}}}`, roleKey, op))}
		}
		c, err := metadata.LoadWithRoleKeys(resources.Factory(), files, keys)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	if err := repo.service.PublishCatalog(ctx, candidate("removed", metadata.RoleKeys{"removed": records.NewID()}), false); !errors.Is(err, metadata.ErrInvalidChange) {
		t.Fatalf("unknown file role accepted: %v", err)
	}
	keys, err := repo.service.RoleKeys(ctx)
	if err != nil || keys["storage_operations"] != role.ID {
		t.Fatal("published role directory", keys, err)
	}
	c := candidate("storage_operations", keys)
	if err := repo.service.PublishCatalog(ctx, c, false); err != nil {
		t.Fatal(err)
	}
	// The old in-memory policy cannot authorize even an administrator after SQL publication.
	check(admin, "files", "read", false, records.ErrUnavailable)
	repo.catalog = c
	repo.service.PrepareRecordModel(c)
	check(human, "files", "create", true, nil)
	check(human, "files", "delete", true, nil)
	check(human, "logs", "read", true, nil)
	check(human, "backups", "read", false, nil)
	if err := repo.Delete(ctx, admin, "Group", group.ID, group.Version); err != nil {
		t.Fatal(err)
	}
	check(human, "files", "delete", false, nil)
	check(human, "logs", "read", false, nil)
	check(human, "files", "read", true, nil)
	if _, err := pool.Exec(ctx, "UPDATE "+accountUsers+" SET "+attr("userType")+"='api' WHERE id=$1", id); err != nil {
		t.Fatal(err)
	}
	check(human, "files", "read", false, iam.ErrInvalidCredential)
}
