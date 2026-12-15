package postgres

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	storageadapter "mpcrm/internal/adapters/storage"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/iam"
	testmeta "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

func TestDelegatedSettingsMutationsPinPriorGrantsUntilCommit(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, nil)
	snap := func() *metadata.Catalog { return repo.catalog }
	accounts := repo.service.Accounts().WithCatalog(snap)
	invite, err := accounts.IssueInvitation(ctx, admin, "delegated", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err := iam.NewRegistration(accounts).Register(ctx, "delegated", "a fixture-only password", &invite); err != nil {
		t.Fatal(err)
	}
	id, _, err := accounts.Credential(ctx, "delegated")
	if err != nil {
		t.Fatal(err)
	}
	human := iam.Principal{SubjectID: id}
	role, err := repo.Create(ctx, admin, "Role", records.Change{Values: map[string]any{"name": "Settings manager", "key": "settings_manager", "users": []any{map[string]any{"id": id}}}})
	if err != nil {
		t.Fatal(err)
	}
	store, err := repo.service.OpenFileStore(ctx, make([]byte, 32), storage.NewAdapters(&storageadapter.Local{}))
	if err != nil {
		t.Fatal(err)
	}
	store = store.WithCatalog(snap)
	candidate := func(grantUpdate bool, object string) *metadata.Catalog {
		t.Helper()
		files := fstest.MapFS{}
		starter, err := fs.ReadFile(resources.Factory(), metadata.GeneralRoleTemplatePath)
		if err != nil {
			t.Fatal(err)
		}
		for _, key := range []string{"general", "settings_manager"} {
			files[metadata.RoleDefinitionPath(key)] = &fstest.MapFile{Data: starter}
		}
		for k, actions := range map[string][]string{"storage": {"read"}, "metadata": {"update"}, "apiKeys": {"create", "update"}} {
			if k == "storage" && grantUpdate {
				actions = append(actions, "update")
			}
			grants := ""
			for i, a := range actions {
				if i != 0 {
					grants += ","
				}
				grants += fmt.Sprintf(`%q:{}`, a)
			}
			files["acl/admin/"+k+".json"] = &fstest.MapFile{Data: []byte(`{"settings_manager":{` + grants + `}}`)}
		}
		if object != "" {
			files["definition/objects/Shared.json"] = &fstest.MapFile{Data: []byte(object)}
			// A definition save includes the same explicit per-role policy the web publisher authors.
			policy, err := json.Marshal(map[string]any{"FormatVersion": 2, "RevisionVersion": 1, "$ownerField": "createdBy", "general": testmeta.InitialGeneralGrants(), "settings_manager": testmeta.InitialGeneralGrants()})
			if err != nil {
				t.Fatal(err)
			}
			files[metadata.ObjectACLPath("Shared")] = &fstest.MapFile{Data: policy}
		}
		keys, err := repo.service.RoleKeys(ctx)
		if err != nil {
			t.Fatal(err)
		}
		catalog, err := metadata.LoadWithRoleKeys(resources.Factory(), files, keys)
		if err != nil {
			t.Fatal(err)
		}
		return catalog
	}
	activate := func(c *metadata.Catalog) { repo.catalog = c; repo.service.PrepareRecordModel(c) }
	c := candidate(false, "")
	if err = repo.service.PublishObjectDefinitions(ctx, c, repo.catalog.Digest(), human); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("candidate granted its own publication", err)
	}
	if _, err := accounts.IssueRecordKey(ctx, human, "No authority", []string{iam.RecordReadScope}); !errors.Is(err, iam.ErrKeyForbidden) {
		t.Fatal("issued without authority", err)
	}
	if err := repo.service.PublishCatalog(ctx, c, false); err != nil {
		t.Fatal(err)
	}
	if _, err := accounts.IssueRecordKey(ctx, admin, "Stale snapshot", []string{}); !errors.Is(err, records.ErrUnavailable) {
		t.Fatalf("API-key write with stale publication returned %v", err)
	}
	if err := store.WithSettingsAccess(ctx, admin, "read", func(storage.Administration) error {
		t.Fatal("storage callback ran against stale policy")
		return nil
	}); !errors.Is(err, records.ErrUnavailable) {
		t.Fatalf("storage settings read with stale publication returned %v", err)
	}
	activate(c)
	// Granting storage/update is a policy change. The definition publisher
	// cannot carry that extra change even when its caller may edit definitions.
	for _, principal := range []iam.Principal{human, admin} {
		if err := repo.service.PublishObjectDefinitions(ctx, candidate(true, "{}"), c.Digest(), principal); !errors.Is(err, records.ErrForbidden) {
			t.Fatalf("definition save with another policy returned %v", err)
		}
	}
	create := func(a storage.Administration) error {
		_, err := a.CreateConnection(ctx, "extra disk", storage.Config{Type: "local", Root: "extra"})
		return err
	}
	if err := store.WithSettingsAccess(ctx, human, "update", create); !errors.Is(err, access.ErrForbidden) {
		t.Fatal("read grant permitted change", err)
	}
	if err := store.WithSettingsAccess(ctx, human, "read", create); !errors.Is(err, access.ErrForbidden) {
		t.Fatal("read callback could change connection", err)
	}
	if err := store.WithSettingsAccess(ctx, human, "read", func(a storage.Administration) error {
		v, err := a.ListConnections(ctx)
		if len(v) != 1 {
			t.Errorf("expected one built-in connection, got %d", len(v))
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := accounts.ListRecordKeys(ctx, human, "", 10, 0); !errors.Is(err, iam.ErrKeyForbidden) {
		t.Fatal("management without list permission", err)
	}
	key, err := accounts.IssueRecordKey(ctx, human, "Managed key", []string{iam.RecordReadScope})
	if err != nil {
		t.Fatal(err)
	}
	if err := accounts.RevokeRecordKey(ctx, human, key.ID); err != nil {
		t.Fatal(err)
	}
	const plain = `{"fields":{"passport":{"type":"short_text"}}}`
	const protected = `{"fields":{"passport":{"type":"short_text","settings":{"protected":true}}}}`
	restricted := candidate(false, protected)
	if err := repo.service.PublishObjectDefinitions(ctx, restricted, c.Digest(), human); !errors.Is(err, records.ErrForbidden) {
		t.Fatalf("delegated creation of protected field: %v", err)
	}
	next := candidate(false, plain)
	if err := repo.service.PublishObjectDefinitions(ctx, next, c.Digest(), human); err != nil {
		t.Fatal(err)
	}
	activate(next)
	if err := repo.service.PublishObjectDefinitions(ctx, restricted, next.Digest(), human); !errors.Is(err, records.ErrForbidden) {
		t.Fatalf("delegated protection change: %v", err)
	}
	if err := repo.service.PublishObjectDefinitions(ctx, restricted, next.Digest(), admin); err != nil {
		t.Fatal(err)
	}
	activate(restricted)
	if err := repo.service.PublishObjectDefinitions(ctx, next, restricted.Digest(), human); !errors.Is(err, records.ErrForbidden) {
		t.Fatalf("delegated removal of protection by omission: %v", err)
	}
	const indexed = `{"settings":{"indexes":{"fields":[{"field":"passport"}]}},"fields":{"passport":{"type":"short_text","settings":{"protected":false}}}}`
	proposed := candidate(false, indexed)
	change := publication.SchemaChange{Version: 1, Base: restricted.Digest(), Target: proposed.Digest(), Objects: map[string]json.RawMessage{"Shared": json.RawMessage(indexed)}}
	if _, err := repo.service.QueueSchemaChange(ctx, human, restricted, proposed, change); !errors.Is(err, records.ErrForbidden) {
		t.Fatalf("delegated removal of protection via schema queue: %v", err)
	}
	// An ordinary edit can preserve a protected field and its setting.
	edited := candidate(false, `{"fields":{"passport":{"type":"short_text","settings":{"protected":true,"label":"Passport"}}}}`)
	if err := repo.service.PublishObjectDefinitions(ctx, edited, restricted.Digest(), human); err != nil {
		t.Fatal(err)
	}
	activate(edited)
	c = candidate(true, plain)
	if err := repo.service.PublishCatalog(ctx, c, false); err != nil {
		t.Fatal(err)
	}
	activate(c)
	if err := store.WithSettingsAccess(ctx, human, "update", func(a storage.Administration) error {
		_, err := pool.Exec(ctx, "SELECT acl_revision FROM "+accountRegistration+" WHERE singleton FOR UPDATE NOWAIT")
		var busy *pgconn.PgError
		if !errors.As(err, &busy) || busy.Code != "55P03" {
			return fmt.Errorf("membership changes not fenced until commit: %v", err)
		}
		return create(a)
	}); err != nil {
		t.Fatal(err)
	}
	row, err := repo.Get(ctx, admin, "Role", role.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = repo.ChangeLink(ctx, admin, "Role", role.ID, "users", records.Ref{Object: "User", ID: id}, false, row.Version); err != nil {
		t.Fatal(err)
	}
	if err := accounts.RevokeRecordKey(ctx, human, key.ID); !errors.Is(err, iam.ErrKeyForbidden) {
		t.Fatal("stale role revoked credential", err)
	}
	if err := store.WithSettingsAccess(ctx, human, "update", create); !errors.Is(err, access.ErrForbidden) {
		t.Fatal("stale role changed settings", err)
	}
	if err := repo.service.PublishObjectDefinitions(ctx, c, c.Digest(), human); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("stale role published equal digest", err)
	}
}
