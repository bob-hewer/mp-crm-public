package postgres

import (
	"errors"
	"fmt"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/iam"
	"mpcrm/resources"
)

func TestStorageDecisionUsesPublishedPurposeAndLiveMembership(t *testing.T) {
	repo, pool, admin := recordFixture(t, nil)
	ctx := t.Context()
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "files reader", []string{"storage:files:read", "storage:files:write", "storage:backups:read", "storage:logs:read"})
	if err != nil {
		t.Fatal(err)
	}
	p, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	check := func(subject iam.Principal, purpose, op string, want bool, wantErr error) {
		t.Helper()
		ok, err := repo.CanAccessStorage(ctx, subject, purpose, op)
		if ok != want || !errors.Is(err, wantErr) {
			t.Fatalf("storage/%s/%s access = %t, %v; want %t, %v", purpose, op, ok, err, want, wantErr)
		}
	}
	check(p, "files", "read", false, nil)
	check(admin, "files", "read", false, iam.ErrInvalidCredential)
	if ok, err := repo.CanAccessResource(ctx, p, "files", "files", "read"); ok || !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatalf("key used human resource API: %t, %v", ok, err)
	}
	_, err = repo.Create(ctx, admin, "Group", records.Change{Values: map[string]any{"name": "Storage client group", "roles": []any{map[string]any{"id": metadata.GeneralRoleID}}, "users": []any{map[string]any{"id": p.SubjectID}}}})
	if err != nil {
		t.Fatal(err)
	}
	check(p, "files", "read", true, nil)
	check(p, "files", "write", true, nil)
	check(p, "files", "delete", false, nil)
	check(p, "files", "update", false, nil)
	check(p, "logs", "read", false, nil)
	check(p, "backups", "read", false, nil)
	limited := p
	limited.KeyScopes = []string{"storage:files:write"}
	check(limited, "files", "read", false, nil)
	if _, err = pool.Exec(ctx, "UPDATE "+recordKeys+" SET scopes=ARRAY['storage:files:read']::text[] WHERE id=$1", p.KeyID); err != nil {
		t.Fatal(err)
	}
	check(p, "files", "write", false, nil)
	check(p, "files", "read", true, nil)
	forged := p
	forged.SubjectID = admin.SubjectID
	check(forged, "files", "read", false, iam.ErrInvalidCredential)
	if err = accounts.RevokeRecordKey(ctx, admin, key.ID); err != nil {
		t.Fatal(err)
	}
	check(p, "files", "read", false, iam.ErrInvalidCredential)
}

// A real integration key must observe the accepted per-purpose overrides, not
// just factory defaults or the rules for the user-files namespace.
func TestStorageTransfersFollowAcceptedOverridesForEachPurpose(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	accounts := repo.service.Accounts()
	var scopes []string
	for _, p := range storage.Purposes() {
		scopes = append(scopes, storage.KeyScope(p, "read"), storage.KeyScope(p, "write"))
	}
	key, err := accounts.IssueRecordKey(ctx, admin, "purpose matrix", scopes)
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = repo.Create(ctx, admin, "Group", records.Change{Values: map[string]any{"name": "Storage group", "roles": []any{map[string]any{"id": metadata.GeneralRoleID}}, "users": []any{map[string]any{"id": actor.SubjectID}}}}); err != nil {
		t.Fatal(err)
	}
	files := fstest.MapFS{}
	for _, x := range []struct{ purpose, action, grant string }{{"files", "read", "null"}, {"backups", "read", "{}"}, {"logs", "create", "{}"}} {
		files["acl/files/"+x.purpose+".json"] = &fstest.MapFile{Data: []byte(fmt.Sprintf(`{"grants":{%q:%s}}`, metadata.GeneralRoleID+"/"+x.action, x.grant))}
	}
	c, err := metadata.Load(resources.Factory(), files)
	if err != nil {
		t.Fatal(err)
	}
	if err = repo.service.PublishCatalog(ctx, c, false); err != nil {
		t.Fatal(err)
	}
	if ok, err := repo.CanAccessStorage(ctx, actor, "files", "read"); ok || !errors.Is(err, records.ErrUnavailable) {
		t.Fatal("served stale resource policy", ok, err)
	}
	repo.catalog = c
	repo.service.PrepareRecordModel(c)
	for _, x := range []struct {
		purpose, op string
		want        bool
	}{{"files", "read", false}, {"files", "write", true}, {"backups", "read", true}, {"backups", "write", false}, {"logs", "read", false}, {"logs", "write", true}} {
		ok, err := repo.CanAccessStorage(ctx, actor, x.purpose, x.op)
		if err != nil || ok != x.want {
			t.Errorf("%s/%s = %v, %v; want %v", x.purpose, x.op, ok, err, x.want)
		}
	}
}
