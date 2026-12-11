package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/iam"
	"mpcrm/internal/migrations"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

// Simulate the published catalog before identity memberships existed. Existing
// accounts, credentials and the registration seal must survive the upgrade.
func TestFactoryMembershipUpgradeAndAdministration(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	db := &Service{sessionPool: pool}
	c, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	d := c.Definitions()
	for _, object := range []string{"Role", "Group"} {
		delete(d.Objects, object)
		delete(d.Protection, "objects/"+object)
	}
	for _, field := range []string{"roles", "groups"} {
		delete(d.Objects["User"].Relations, field)
		delete(d.Objects["User"].Fields, field)
		delete(d.Protection["objects/User"].Fields, field)
	}
	d.ACLDigest = ""
	old, err := metadata.Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	model, err := schema.Project(old)
	if err != nil {
		t.Fatal(err)
	}
	def, err := json.Marshal(old.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	_, err = (migrations.Executor{Pool: pool, Reconcile: func(ctx context.Context, tx pgx.Tx, first bool) error {
		if err := reconcileSystemUser(ctx, tx, first); err != nil {
			return err
		}
		if err := reconcileAccounts(ctx, tx, first); err != nil {
			return err
		}
		return reconcileRecordStore(ctx, tx)
	}}).Apply(ctx, schema.Publication{Model: model, Definition: def, CheckTransition: schema.CheckTransition})
	if err != nil {
		t.Fatal(err)
	}
	accounts := db.Accounts()
	reg := iam.NewRegistration(accounts)
	const pass = "adequate test password"
	if err = reg.Register(ctx, "membershipadmin", pass, nil); err != nil {
		t.Fatal(err)
	}
	id, _, err := accounts.Credential(ctx, "membershipadmin")
	if err != nil {
		t.Fatal(err)
	}
	admin := iam.Principal{SubjectID: id}
	key, err := accounts.IssueRecordKey(ctx, admin, "Client", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	invite, err := accounts.IssueInvitation(ctx, admin, "memberuser", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err = reg.Register(ctx, "memberuser", pass, &invite); err != nil {
		t.Fatal(err)
	}
	userID, _, err := accounts.Credential(ctx, "memberuser")
	if err != nil {
		t.Fatal(err)
	}

	identitySnapshot := func() string {
		t.Helper()
		var value string
		if err := pool.QueryRow(ctx, `SELECT jsonb_agg(to_jsonb(u) ORDER BY u.id)::text FROM mpcrm_data.obj_user u`).Scan(&value); err != nil {
			t.Fatal(err)
		}
		return value
	}
	before := identitySnapshot()
	if err = db.PublishCatalog(ctx, c, false); err != nil {
		t.Fatal(err)
	}
	if ready, err := reg.Available(ctx); err != nil || ready {
		t.Fatal("registration seal after upgrade", ready, err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	repo := newACLFixture(db, c, nil)
	read := func(object, id string) records.Row {
		t.Helper()
		row, err := repo.Get(ctx, admin, object, id)
		if err != nil {
			t.Fatalf("read %s: %v", object, err)
		}
		return row
	}
	ids := func(row records.Row, field string) []string {
		t.Helper()
		items, ok := row.Values[field].([]any)
		if !ok {
			t.Fatalf("missing collection %s on row %s", field, row.ID)
		}
		ids := make([]string, len(items))
		for i, item := range items {
			ids[i] = item.(map[string]any)["id"].(string)
		}
		return ids
	}
	values := func(id string) []any { return []any{map[string]any{"id": id}} }
	human, client := read("User", userID), read("User", api.SubjectID)
	for _, user := range []records.Row{human, client} {
		if len(ids(user, "roles")) != 0 || len(ids(user, "groups")) != 0 {
			t.Fatal("preexisting identity received membership on upgrade", user.ID)
		}
	}
	role, err := repo.Create(ctx, admin, "Role", records.Change{Values: map[string]any{"name": "Readers", "key": "readers", "users": values(userID)}})
	if err != nil {
		t.Fatal(err)
	}
	group, err := repo.Create(ctx, admin, "Group", records.Change{Values: map[string]any{"name": "Operators", "users": values(api.SubjectID), "roles": values(role.ID)}})
	if err != nil {
		t.Fatal(err)
	}
	humanAfter, clientAfter := read("User", userID), read("User", api.SubjectID)
	if humanAfter.Version <= human.Version || clientAfter.Version <= client.Version || !slices.Equal(ids(humanAfter, "roles"), []string{role.ID}) || !slices.Equal(ids(clientAfter, "groups"), []string{group.ID}) || !slices.Equal(ids(read("Role", role.ID), "groups"), []string{group.ID}) {
		t.Fatal("administrator membership assignment or inverse record versions were lost")
	}
	if _, err := repo.Update(ctx, admin, "User", userID, records.Change{Version: humanAfter.Version, Values: map[string]any{"roles": []any{}}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("generic User mutation", err)
	}
	// The human has this role directly. The API user inherits it from Group.
	// Even a configured write grant cannot delegate membership administration.
	for _, object := range []string{"User", "Group"} {
		grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}
		if object == "Group" {
			grants = append(grants, records.RoleGrant{RoleID: role.ID, Action: "update", Scope: "all"})
		}
		if err := repo.publishACL(ctx, admin, object, records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	for _, principal := range []iam.Principal{{SubjectID: userID}, api} {
		if _, err := repo.Get(ctx, principal, "Group", group.ID); err != nil {
			t.Fatal("configured group read grant was not effective", err)
		}
		if _, err := repo.ChangeLink(ctx, principal, "Group", group.ID, "users", records.Ref{Object: "User", ID: userID}, true, group.Version); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("unprivileged membership mutation", err)
		}
	}
	if err := repo.Delete(ctx, admin, "Group", group.ID, group.Version); err != nil {
		t.Fatal(err)
	}
	clientAfterDelete := read("User", api.SubjectID)
	if clientAfterDelete.Version <= clientAfter.Version || len(ids(clientAfterDelete, "groups")) != 0 || len(ids(read("Role", role.ID), "groups")) != 0 {
		t.Fatal("deleted group still contributes visible membership or stale user version")
	}
	if after := identitySnapshot(); before != after {
		t.Fatal("membership management modified identity rows")
	}
}
