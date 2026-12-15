package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func addLegacyACLStores(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	_, err := pool.Exec(t.Context(), `CREATE TABLE `+aclObjects+`(object_key text PRIMARY KEY,owner_field text NOT NULL,group_field text NOT NULL);
 CREATE TABLE `+aclGrants+`(object_key text NOT NULL REFERENCES `+aclObjects+`,role_id uuid NOT NULL REFERENCES `+objectTable("Role")+`,action text NOT NULL,scope text NOT NULL,fields text[],field_access jsonb,attribute_access jsonb,PRIMARY KEY(object_key,role_id,action,scope));
 ALTER TABLE `+accountRegistration+` ADD COLUMN acl_object_store oid, ADD COLUMN acl_grant_store oid;
 UPDATE `+accountRegistration+` SET acl_object_store='`+aclObjects+`'::regclass::oid, acl_grant_store='`+aclGrants+`'::regclass::oid WHERE singleton`)
	if err != nil {
		t.Fatal(err)
	}
}
func TestLegacyACLTransferIsAtomicAndRetainsInactiveRoles(t *testing.T) {
	f, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	ctx := t.Context()
	role, err := f.Create(ctx, p, "Role", records.Change{Values: map[string]any{"name": "Past role", "key": "past_role"}})
	if err != nil {
		t.Fatal(err)
	}
	if err = f.Delete(ctx, p, "Role", role.ID, role.Version); err != nil {
		t.Fatal(err)
	}
	// The old SQL stores represent the state immediately before the upgrade.
	addLegacyACLStores(t, pool)
	if _, err = pool.Exec(ctx, "INSERT INTO "+aclObjects+" VALUES('Note','createdBy','')"); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, "INSERT INTO "+aclGrants+` VALUES('Note',$1,'read','own',ARRAY['name'],'{"createdAt":false}',NULL)`, role.ID); err != nil {
		t.Fatal(err)
	}
	legacy, err := f.service.LegacyRecordACL(ctx)
	if err != nil || len(legacy["Note"].Grants) != 1 || legacy["Note"].Grants[0].RoleID != role.ID {
		t.Fatal("lost inactive role", legacy, err)
	}
	base, _ := f.catalog.ObjectACL("Note")
	desired := metadata.NormalizeLegacyACL(legacy["Note"], base)
	candidate, _, err := f.candidate(ctx, "Note", desired)
	if err != nil {
		t.Fatal(err)
	}
	// An old writer committed after the export and before publication.
	if _, err = pool.Exec(ctx, "UPDATE "+aclGrants+" SET fields=ARRAY[]::text[]"); err != nil {
		t.Fatal(err)
	}
	if err = f.service.PublishCatalogExpected(ctx, candidate, false, f.catalog.Digest()); err == nil {
		t.Fatal("stale export dropped SQL policies")
	}
	current, err := f.service.CatalogPublication(ctx)
	if err != nil || current != f.catalog.Digest() {
		t.Fatal("failed transfer changed accepted publication", current, err)
	}
	legacy, err = f.service.LegacyRecordACL(ctx)
	if err != nil || legacy["Note"].Grants[0].Fields == nil || len(legacy["Note"].Grants[0].Fields) != 0 {
		t.Fatal("failed transfer lost a changed grant", legacy, err)
	}
	candidate, _, err = f.candidate(ctx, "Note", metadata.NormalizeLegacyACL(legacy["Note"], base))
	if err != nil {
		t.Fatal(err)
	}
	if err = f.service.PublishCatalogExpected(ctx, candidate, false, current); err != nil {
		t.Fatal("cannot migrate a policy with an inactive role", err)
	}
	legacy, err = f.service.LegacyRecordACL(ctx)
	if err != nil || legacy != nil {
		t.Fatal("legacy store not retired", legacy, err)
	}
	if err = f.service.PublishCatalog(ctx, candidate, false); err != nil {
		t.Fatal("restart after migration", err)
	}
	if err = f.service.PublishObjectACL(ctx, candidate, candidate.Digest(), p, "Note"); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("web PUT referenced inactive role", err)
	}
}
func TestLegacyACLRejectsSubstitutedSQLStore(t *testing.T) {
	f, pool, _ := aclRecordFixture(t, nil)
	addLegacyACLStores(t, pool)
	if _, err := pool.Exec(t.Context(), "ALTER TABLE "+aclGrants+" RENAME TO lost_grants; CREATE TABLE "+aclGrants+"(LIKE "+recordNamespace+".lost_grants INCLUDING ALL)"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.LegacyRecordACL(t.Context()); err == nil {
		t.Fatal("export accepted replacement ACL store")
	}
	if err := f.service.PublishCatalog(t.Context(), f.catalog, false); err == nil {
		t.Fatal("startup accepted replacement ACL store")
	}
}
