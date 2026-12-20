package postgres

import (
	"context"
	"errors"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/iam"
	"mpcrm/internal/migrations"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

func TestGeneralRoleSurvivesStartupAndCannotBeDeleted(t *testing.T) {
	repo, pool, p := recordFixture(t, nil)
	ctx := t.Context()
	const id = metadata.GeneralRoleID
	role, err := repo.Get(ctx, p, "Role", id)
	if err != nil || role.Values["name"] != "General" || role.Values["key"] != "general" {
		t.Fatal("missing factory General role", role, err)
	}
	if _, err := repo.Update(ctx, p, "Role", id, records.Change{Version: role.Version, Values: map[string]any{"key": "other"}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("rewrote factory role key", err)
	}
	if _, err := repo.Create(ctx, p, "Role", records.Change{Values: map[string]any{"name": "Duplicate", "key": "general"}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("created another role with the factory key", err)
	}
	if err := repo.Delete(ctx, p, "Role", id, role.Version); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("deleted General", err)
	}
	if _, err := repo.Update(ctx, p, "Role", id, records.Change{Version: role.Version, Values: map[string]any{"name": "Everyone"}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("renamed General", err)
	}
	// Preserve names already chosen before the role became read-only.
	if _, err := pool.Exec(ctx, "UPDATE "+objectTable("Role")+" SET "+attr("name")+"='Everyone' WHERE id=$1", id); err != nil {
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
	role, err := repo.Create(ctx, p, "Role", records.Change{Values: map[string]any{"name": "Reader", "key": "reader"}})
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
	if _, err = pool.Exec(ctx, "UPDATE "+objectTable("Role")+" SET "+attr("name")+"='Customer data' WHERE id=$1", role.ID); err != nil {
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
	if _, err := repo.List(ctx, api, "Note", records.ListOptions{Limit: 10}); !errors.Is(err, records.ErrForbidden) {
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

// Publish the previous storage model with a renamed General and its membership.
// Replaying the new publication must distinguish that upgrade from later key loss.
func TestUpgradeGeneralRoleKey(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	db := &Service{sessionPool: pool}
	if keys, err := db.RoleKeys(ctx); err != nil || len(keys) != 0 {
		t.Fatal("fresh database has custom role identities", keys, err)
	}
	const legacyID = "7ffa6da8-b69d-4c7f-9cad-7760b8336ae4"
	const legacyKey = "role7ffa6da8b69d4c7f9cad7760b8336ae4"
	next, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	d := next.Definitions()
	delete(d.Objects["Role"].Fields, "key")
	delete(d.Objects["Role"].Settings, "indexes")
	delete(d.Protection["objects/Role"].Fields, "key")
	old, err := metadata.Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	initOld := func(ctx context.Context, tx pgx.Tx, first bool) error {
		if err := reconcileSystemUser(ctx, tx, first); err != nil {
			return err
		}
		if err := reconcileAccounts(ctx, tx, first); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "INSERT INTO "+accountIdentities+"(id,object_key) VALUES($1,'Role'),($2,'Role')", metadata.GeneralRoleID, legacyID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO mpcrm_data.obj_role (id,a_name,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
VALUES($1,'Everyone',now(),now(),$2,$2),($3,'Everyone',now(),now(),$2,$2)`, metadata.GeneralRoleID, iam.SystemUserID, legacyID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "INSERT INTO "+edgeTable("Role", "users")+"(id,source_id,target_id) VALUES(gen_random_uuid(),$1,$2)", metadata.GeneralRoleID, iam.SystemUserID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "ALTER TABLE "+accountRegistration+" ADD COLUMN general_role_installed boolean NOT NULL DEFAULT true CHECK(general_role_installed)"); err != nil {
			return err
		}
		if err := reconcileRecordStore(ctx, tx); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "UPDATE "+lifecycle+" SET deleted_at=now() WHERE id=$1", legacyID)
		return err
	}
	if err = schema.Publish(ctx, old, "", migrations.Executor{Pool: pool, Reconcile: initOld}.Apply); err != nil {
		t.Fatal("install previous schema", err)
	}
	for i := 0; i < 2; i++ {
		keys, err := db.RoleKeys(ctx)
		if err != nil || len(keys) != 2 || keys["general"] != metadata.GeneralRoleID || keys[legacyKey] != legacyID {
			t.Fatal("role key lookup before upgrade/replay", keys, err)
		}
		if err = db.PublishCatalog(ctx, next, false); err != nil {
			t.Fatal("upgrade/replay", err)
		}
		var preserved bool
		err = pool.QueryRow(ctx, `SELECT EXISTS (SELECT FROM mpcrm_data.obj_role r
JOIN mpcrm_data.rel_role__users u ON u.source_id=r.id
WHERE r.id=$1 AND r.a_key='general' AND r.a_name='Everyone' AND u.target_id=$2)
AND EXISTS (SELECT FROM mpcrm_data.obj_role r JOIN `+lifecycle+` l USING (id)
WHERE r.id=$3 AND r.a_key=$4 AND l.deleted_at IS NOT NULL)`, metadata.GeneralRoleID, iam.SystemUserID, legacyID, legacyKey).Scan(&preserved)
		if err != nil || !preserved {
			t.Fatal("upgrade did not preserve the role identity, key, name and assignment", preserved, err)
		}
	}
	for _, corrupted := range []any{"somebody_else", nil} {
		if _, err := pool.Exec(ctx, `UPDATE mpcrm_data.obj_role SET a_key=$1 WHERE id=$2`, corrupted, metadata.GeneralRoleID); err != nil {
			t.Fatal(err)
		}
		if err := db.PublishCatalog(ctx, next, false); err == nil {
			t.Fatal("accepted damaged factory key", corrupted)
		}
		var unchanged bool
		if err := pool.QueryRow(ctx, `SELECT a_key IS NOT DISTINCT FROM $1 FROM mpcrm_data.obj_role WHERE id=$2`, corrupted, metadata.GeneralRoleID).Scan(&unchanged); err != nil || !unchanged {
			t.Fatal("replaced existing data during replay", corrupted, err)
		}
	}
}

func TestLegacyRoleKeyCollisionsLeaveExistingKeysIntact(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	db := &Service{sessionPool: pool}
	// A site may have configured its own Role.key before upgrading.
	const id = "27e9d54a-420a-4cf8-afba-f84f078bd227"
	const other = "a232a9af-2d13-486b-80f3-52ec3143d31a"
	const occupied = "role27e9d54a420a4cf8afbaf84f078bd227"
	if _, err := pool.Exec(ctx, `CREATE SCHEMA mpcrm_data;
CREATE TABLE mpcrm_data.publication_state(singleton boolean);
CREATE TABLE mpcrm_data.obj_role(id uuid PRIMARY KEY, a_key text)`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO mpcrm_data.obj_role VALUES ($1,NULL),($2,$3),($4,NULL)`, id, other, occupied, metadata.GeneralRoleID); err != nil {
		t.Fatal(err)
	}
	keys, err := db.RoleKeys(ctx)
	if err != nil || keys[occupied] != other || keys[occupied+"1"] != id || keys["general"] != metadata.GeneralRoleID {
		t.Fatal("backfill would overwrite existing role keys", keys, err)
	}
	if _, err := pool.Exec(ctx, `UPDATE mpcrm_data.obj_role SET a_key='not a key' WHERE id=$1`, other); err != nil {
		t.Fatal(err)
	}
	if _, err := db.RoleKeys(ctx); err == nil {
		t.Fatal("accepted a customer key that cannot be represented in an ACL")
	}
	if _, err := pool.Exec(ctx, `UPDATE mpcrm_data.obj_role SET a_key='general' WHERE id=$1`, other); err != nil {
		t.Fatal(err)
	}
	if _, err := db.RoleKeys(ctx); err == nil {
		t.Fatal("accepted factory key occupied by a customer role")
	}
}
