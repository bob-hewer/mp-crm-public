package postgres

import (
	"errors"
	"reflect"
	"slices"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestObjectACLResolvesOnlyLiveMembershipsAndPreservesScopeFieldPairs(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := recordFixture(t, fstest.MapFS{"definition/objects/Invoice.json": {Data: []byte(`{"fields":{"teams":{"type":"relation_many"},"archivedOwner":{"type":"relation","settings":{"archived":true}}},"relations":{"teams":{"targets":["Group"]},"archivedOwner":{"targets":["User"]}}}`)}})
	makeRecord := func(obj string) string {
		t.Helper()
		row, err := repo.Create(ctx, admin, obj, records.Change{Values: map[string]any{"name": obj}})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	direct, inherited, stale, group := makeRecord("Role"), makeRecord("Role"), makeRecord("Role"), makeRecord("Group")
	account := (&Service{sessionPool: pool}).Accounts()
	key, err := account.IssueRecordKey(ctx, admin, "Client", []string{iam.RecordReadScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := account.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	if canManage, err := account.CanManageMetadata(ctx, api); err != nil || canManage {
		t.Fatalf("real API key was accepted for metadata administration: %v", err)
	}
	if _, err := repo.ObjectACL(ctx, api, "Invoice"); !errors.Is(err, records.ErrForbidden) {
		t.Fatalf("API key read object policy: %v", err)
	}
	grant := func(id, scope string, fields []string) records.RoleGrant {
		return records.RoleGrant{RoleID: id, Action: "read", Scope: scope, Fields: fields}
	}
	policy := records.ObjectACL{OwnerField: "createdBy", GroupField: "teams", Grants: []records.RoleGrant{grant(direct, "own", []string{"name"}), grant(inherited, "group", []string{}), grant(stale, "all", nil)}}
	policy.Grants[0].FieldAccess = map[string]bool{"teams": false}
	policy.Grants[0].AttributeAccess = map[string]bool{"createdById": true, "createdByName": false}
	empty, err := repo.ObjectACL(ctx, admin, "Invoice")
	if err != nil || !slices.Equal(empty.AvailableScopes, []string{"all"}) {
		t.Fatalf("unconfigured ownership options: %#v %v", empty, err)
	}
	if err := repo.ReplaceObjectACL(ctx, api, "Invoice", policy); !errors.Is(err, records.ErrForbidden) {
		t.Fatalf("API subject managed policies: %v", err)
	}
	if _, err := repo.ObjectACL(ctx, iam.Principal{}, "Invoice"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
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
	if err := repo.ReplaceObjectACL(ctx, admin, "Invoice", policy); err != nil {
		t.Fatal(err)
	}
	if rev() <= before {
		t.Fatal("policy change did not invalidate earlier authorization")
	}
	saved := rev()
	if err := repo.ReplaceObjectACL(ctx, admin, "Invoice", policy); err != nil || rev() != saved {
		t.Fatalf("unchanged PUT invalidated prior successful operations: %v", err)
	}
	got, err := repo.ObjectACL(ctx, admin, "Invoice")
	if err != nil || got.OwnerField != "createdBy" || got.GroupField != "teams" || !slices.Equal(got.AvailableScopes, []string{"all", "own", "group"}) || len(got.Grants) != 3 {
		t.Fatalf("stored policy %#v: %v", got, err)
	}
	for _, g := range policy.Grants {
		if !slices.ContainsFunc(got.Grants, func(x records.RoleGrant) bool { return reflect.DeepEqual(x, g) }) {
			t.Errorf("grant lost or widened: %#v", g)
		}
	}
	for _, extra := range []records.RoleGrant{
		{RoleID: direct, Action: "read", Scope: "all", FieldAccess: map[string]bool{"createdById": false}},
		{RoleID: direct, Action: "read", Scope: "all", AttributeAccess: map[string]bool{"createdBy": false}},
	} {
		if err := repo.ReplaceObjectACL(ctx, admin, "Invoice", records.ObjectACL{Grants: []records.RoleGrant{extra}}); !errors.Is(err, records.ErrInvalid) {
			t.Fatalf("invalid exception %+v: %v", extra, err)
		}
	}
	for _, bad := range []records.ObjectACL{
		{OwnerField: "updatedBy", Grants: []records.RoleGrant{}},
		{OwnerField: "archivedOwner", Grants: []records.RoleGrant{}},
		{OwnerField: "teams", Grants: policy.Grants},
		{GroupField: "createdBy", Grants: policy.Grants},
		{Grants: []records.RoleGrant{grant(direct, "own", nil)}},
		{Grants: []records.RoleGrant{grant(direct, "all", []string{"missing"})}},
		{Grants: []records.RoleGrant{grant(direct, "all", nil), grant(direct, "all", nil)}},
		{Grants: []records.RoleGrant{grant(group, "all", nil)}},
		{Grants: []records.RoleGrant{{RoleID: direct, Action: "delete", Scope: "all", Fields: []string{"name"}}}},
	} {
		if err := repo.ReplaceObjectACL(ctx, admin, "Invoice", bad); !errors.Is(err, records.ErrInvalid) {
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
	decision := func(p iam.Principal) recordACLDecision {
		t.Helper()
		var d recordACLDecision
		err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			var err error
			d, err = resolveRecordACL(ctx, tx, p, "Invoice")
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
	if _, err := pool.Exec(ctx, "UPDATE "+lifecycle+" SET deleted_at=now() WHERE id=$1", group); err != nil {
		t.Fatal(err)
	}
	if d = decision(api); len(d.Groups) != 0 || len(d.Grants) != 1 || d.Grants[0].RoleID != direct {
		t.Fatalf("deleted group still contributes: %#v", d)
	}
	if err := repo.ReplaceObjectACL(ctx, admin, "Invoice", records.ObjectACL{Grants: []records.RoleGrant{}}); err != nil {
		t.Fatal(err)
	}
	if d = decision(api); len(d.Grants) != 0 {
		t.Fatal("cleared policy still authorized operation")
	}
}

// Publishing the same catalog again must never accept a replacement for the
// installed permission table. An administrator must restore the original.
func TestObjectACLRejectsReplacedGrantStorageOnRestart(t *testing.T) {
	repo, pool, _ := recordFixture(t, nil)
	if _, err := pool.Exec(t.Context(), "ALTER TABLE "+aclGrants+" RENAME TO lost_grants; CREATE TABLE "+aclGrants+"(LIKE "+recordNamespace+".lost_grants INCLUDING ALL)"); err != nil {
		t.Fatal(err)
	}
	if err := (&Service{sessionPool: pool}).PublishCatalog(t.Context(), repo.snapshot(), false); err == nil {
		t.Fatal("replacement ACL store accepted")
	}
}
