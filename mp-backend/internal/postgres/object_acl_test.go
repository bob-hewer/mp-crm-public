package postgres

import (
	"errors"
	"io/fs"
	"reflect"
	"slices"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/resources"
)

func TestDelegatedRoleInspectionRequiresBothGrants(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	accounts := repo.service.Accounts()
	invite, err := accounts.IssueInvitation(ctx, admin, "role.reader", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err := iam.NewRegistration(accounts).Register(ctx, "role.reader", "a fixture-only password", &invite); err != nil {
		t.Fatal(err)
	}
	id, _, err := accounts.Credential(ctx, "role.reader")
	if err != nil {
		t.Fatal(err)
	}
	reader := iam.Principal{SubjectID: id}
	role, err := repo.Create(ctx, admin, "Role", records.Change{Values: map[string]any{
		"name": "Reader", "key": "reader", "users": []any{map[string]any{"id": id}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	def, err := fs.ReadFile(resources.Factory(), metadata.GeneralRoleTemplatePath)
	if err != nil {
		t.Fatal(err)
	}
	repo.files[metadata.GeneralRoleTemplatePath] = &fstest.MapFile{Data: def}
	const grant = `{"reader":{"read":{}}}`
	repo.publishAdminPolicy(t, "roles", grant)
	inspect := func(want error) metadata.RoleInspection {
		t.Helper()
		view, err := repo.InspectRole(ctx, reader, metadata.GeneralRoleKey)
		if !errors.Is(err, want) || err != nil && view.Policies != nil {
			t.Fatalf("inspecting general: %v, want %v", err, want)
		}
		return view
	}
	inspect(records.ErrForbidden) // roles.read cannot grant Role access by itself.
	allow := func(scope string, fields []string) {
		t.Helper()
		policy, _ := repo.catalog.RecordACL("Role", map[string]bool{metadata.GeneralRoleID: true})
		policy.Grants = append(policy.Grants, metadata.RoleGrant{RoleID: role.ID, Action: "read", Scope: scope, Fields: fields})
		if err := repo.publishACL(ctx, admin, "Role", policy); err != nil {
			t.Fatal(err)
		}
	}
	allow("own", nil)
	inspect(records.ErrNotFound)
	allow("all", []string{"name"})
	inspect(records.ErrNotFound)
	allow("all", nil)
	view := inspect(nil)
	if view.RoleID != metadata.GeneralRoleID || view.Revision != repo.catalog.Digest() ||
		view.Definition.Objects.OwnerField != "createdBy" || len(view.Policies["Role"].Grants) == 0 {
		t.Fatal("incomplete role projection")
	}
	for object, p := range view.Policies {
		if p.Grants == nil {
			t.Fatalf("null grant collection for %s", object)
		}
		for _, g := range p.Grants {
			if g.RoleID != view.RoleID {
				t.Fatalf("unrelated role in %s", object)
			}
		}
	}
	repo.publishAdminPolicy(t, "users", grant)
	repo.publishAdminPolicy(t, "roles", `{"reader":{}}`)
	inspect(records.ErrForbidden)
	if row, err := repo.Get(ctx, reader, "Role", metadata.GeneralRoleID); err != nil || row.Values["key"] != metadata.GeneralRoleKey {
		t.Fatalf("ordinary role reference unavailable: %v", err)
	} else if _, ok := row.Values["users"]; ok {
		t.Fatal("users.read exposed role members")
	}
}

func TestObjectACLResolvesOnlyLiveMembershipsAndPreservesScopeFieldPairs(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Invoice.json": {Data: []byte(`{"fields":{"teams":{"type":"relation_many"},"archivedOwner":{"type":"relation","settings":{"archived":true}}},"relations":{"teams":{"targets":["Group"]},"archivedOwner":{"targets":["User"]}}}`)}})
	makeRecord := func(obj, name string) string {
		t.Helper()
		values := map[string]any{"name": name}
		if obj == "Role" {
			values["key"] = name
		}
		row, err := repo.Create(ctx, admin, obj, records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	direct, inherited, stale, group := makeRecord("Role", "direct"), makeRecord("Role", "inherited"), makeRecord("Role", "stale"), makeRecord("Group", "team")
	account := (&Service{sessionPool: pool}).Accounts()
	key, err := account.IssueRecordKey(ctx, admin, "Client", []string{iam.RecordReadScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := account.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	if canManage, err := account.IsAdministrator(ctx, api); err != nil || canManage {
		t.Fatalf("real API key was accepted for metadata administration: %v", err)
	}
	grant := func(id, scope string, fields []string) records.RoleGrant {
		return records.RoleGrant{RoleID: id, Action: "read", Scope: scope, Fields: fields}
	}
	policy := records.ObjectACL{OwnerField: "createdBy", GroupField: "teams", Grants: []records.RoleGrant{grant(direct, "own", []string{"name"}), grant(inherited, "group", []string{}), grant(stale, "all", nil)}}
	policy.Grants[0].FieldAccess = map[string]metadata.AccessLevel{"teams": metadata.AccessNone}
	policy.Grants[0].AttributeAccess = map[string]metadata.AccessLevel{"createdById": metadata.AccessAll, "createdByName": metadata.AccessNone}
	empty, ok := repo.catalog.ObjectACL("Invoice")
	if !ok || empty.OwnerField != "createdBy" || empty.GroupField != "" || !slices.Equal(empty.AvailableScopes, []string{"all", "own"}) {
		t.Fatalf("factory ownership options: %#v %v", empty, err)
	}
	if err := repo.publishACL(ctx, api, "Invoice", policy); !errors.Is(err, records.ErrForbidden) {
		t.Fatalf("API subject managed policies: %v", err)
	}
	rev := func() int64 {
		t.Helper()
		var n int64
		err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			var err error
			n, err = recordACLRevision(ctx, tx)
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	before := rev()
	if err := repo.publishACL(ctx, admin, "Invoice", policy); err != nil {
		t.Fatal(err)
	}
	if rev() <= before {
		t.Fatal("policy change did not invalidate earlier authorization")
	}
	saved := rev()
	if err := repo.publishACL(ctx, admin, "Invoice", policy); err != nil || rev() != saved {
		t.Fatalf("unchanged PUT invalidated prior successful operations: %v", err)
	}
	got, ok := repo.catalog.ObjectACL("Invoice")
	if !ok || got.OwnerField != "createdBy" || got.GroupField != "teams" || !slices.Equal(got.AvailableScopes, []string{"all", "own", "group"}) || len(got.Grants) != 3 {
		t.Fatalf("stored policy %#v: %v", got, err)
	}
	for _, g := range policy.Grants {
		if !slices.ContainsFunc(got.Grants, func(x records.RoleGrant) bool { return reflect.DeepEqual(x, g) }) {
			t.Errorf("grant lost or widened: %#v", g)
		}
	}
	for _, extra := range []records.RoleGrant{
		{RoleID: direct, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"createdById": metadata.AccessNone}},
		{RoleID: direct, Action: "read", Scope: "all", AttributeAccess: map[string]metadata.AccessLevel{"createdBy": metadata.AccessNone}},
	} {
		if err := repo.publishACL(ctx, admin, "Invoice", records.ObjectACL{Grants: []records.RoleGrant{extra}}); err == nil {
			t.Fatalf("invalid exception %+v: %v", extra, err)
		}
	}
	for _, bad := range []records.ObjectACL{
		{OwnerField: "updatedBy", Grants: []records.RoleGrant{}},
		{OwnerField: "archivedOwner", Grants: []records.RoleGrant{}},
		{OwnerField: "teams", Grants: policy.Grants},
		{GroupField: "createdBy", Grants: policy.Grants},
		{OwnerField: "unknownUserRelation", Grants: []records.RoleGrant{grant(direct, "own", nil)}},
		{Grants: []records.RoleGrant{grant(direct, "all", []string{"missing"})}},
		{Grants: []records.RoleGrant{grant(direct, "all", nil), grant(direct, "all", nil)}},
		{Grants: []records.RoleGrant{grant(group, "all", nil)}},
		{Grants: []records.RoleGrant{{RoleID: direct, Action: "delete", Scope: "all", Fields: []string{"name"}}}},
	} {
		if err := repo.publishACL(ctx, admin, "Invoice", bad); err == nil {
			t.Fatalf("bad policy %#v: %v", bad, err)
		}
	}
	add := func(obj, field, a, b string) {
		t.Helper()
		_, err := pool.Exec(ctx, "INSERT INTO "+edgeTable(obj, field)+" (id,source_id,target_id) VALUES(pg_catalog.gen_random_uuid(),$1,$2)", a, b)
		if err != nil {
			t.Fatal(err)
		}
	}
	add("Role", "users", direct, api.SubjectID)
	add("Group", "users", group, api.SubjectID)
	add("Group", "roles", group, inherited)
	add("Group", "roles", group, stale)
	if _, err := pool.Exec(ctx, "UPDATE "+lifecycle+" SET deleted_at=now() WHERE id=$1", stale); err != nil {
		t.Fatal(err)
	}
	decision := func(p iam.Principal) metadata.RecordAccess {
		t.Helper()
		var d metadata.RecordAccess
		err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			var err error
			t := &recordTx{Tx: tx, ctx: ctx, actor: p, recordModel: repo.modelFor(repo.catalog), decisions: map[string]metadata.RecordAccess{}}
			d, err = t.decision("Invoice")
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		return d
	}
	if !decision(admin).Admin {
		t.Fatal("live administrator not recognized")
	}
	d := decision(api)
	if d.Admin || !slices.Equal(d.Groups, []string{group}) || len(d.Grants) != 2 || d.GroupField != "teams" {
		t.Fatalf("unexpected decision: %#v", d)
	}
	for _, g := range policy.Grants[:2] {
		if !slices.ContainsFunc(d.Grants, func(x records.RoleGrant) bool { return reflect.DeepEqual(x, g) }) {
			t.Fatalf("permission widened or dropped: %#v %#v", g, d)
		}
	}
	if _, err := pool.Exec(ctx, "WITH moved AS (UPDATE "+lifecycle+" SET deleted_at=now() WHERE id=$1 RETURNING id) UPDATE "+objectTable("Group")+" SET in_trash=TRUE WHERE id IN (SELECT id FROM moved)", group); err != nil {
		t.Fatal(err)
	}
	if d = decision(api); len(d.Groups) != 0 || len(d.Grants) != 1 || d.Grants[0].RoleID != direct {
		t.Fatalf("deleted group still contributes: %#v", d)
	}
	if err := repo.publishACL(ctx, admin, "Invoice", records.ObjectACL{Grants: []records.RoleGrant{}}); err != nil {
		t.Fatal(err)
	}
	if d = decision(api); len(d.Grants) != 0 {
		t.Fatal("cleared policy still authorized operation")
	}
}
