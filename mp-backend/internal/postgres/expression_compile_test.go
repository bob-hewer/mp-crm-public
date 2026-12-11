package postgres

import (
	"errors"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestCompileExpression(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{
 "fields":{"qty":{"type":"integer"},"price":{"type":"decimal"},"private":{"type":"decimal","settings":{"query":{"filter":false}}},
 "deal":{"type":"relation"},"deals":{"type":"relation_many"}},
 "relations":{"deal":{"targets":["Deal"]},"deals":{"targets":["Deal"]}}}`)},
		"definition/objects/Deal.json": {Data: []byte(`{
 "fields":{"price":{"type":"decimal"},"limit":{"type":"integer"},"previous":{"type":"relation"}},
 "relations":{"previous":{"targets":["Deal"]}}}`)},
	})
	check := func(actor iam.Principal, source, text string, paths ...string) {
		t.Helper()
		program, err := repo.CompileExpression(ctx, actor, "Note", source, text)
		if err != nil || program == nil || program.Root == nil || program.Version < 1 || program.Result == "" || len(program.Dependencies) != len(paths) {
			t.Fatalf("%s: %+v %v", text, program, err)
		}
		for _, path := range paths {
			if !slices.Contains(program.Dependencies, path) {
				t.Fatalf("%s: missing %s in %v", text, path, program.Dependencies)
			}
		}
	}
	reject := func(actor iam.Principal, source, text string, want error) {
		t.Helper()
		program, err := repo.CompileExpression(ctx, actor, "Note", source, text)
		if program != nil || !errors.Is(err, want) {
			t.Fatalf("%s: %+v %v, want %v", text, program, err, want)
		}
	}
	// No Note or Deal rows exist. Binding only needs the published model.
	check(admin, "", "{qty} * {price}", "qty", "price")
	check(admin, "", "Итого {{ SUM({deals.price}) }}", "deals.price")
	check(admin, "Deal", "{$source.limit}", "$source.limit")
	reject(admin, "", "{$source.limit}", records.ErrInvalid)
	reject(admin, "Deal", "{qty}", records.ErrInvalid)
	reject(admin, "", "{private}", records.ErrInvalid)
	reject(admin, "", "{deal.previous.previous.price}", records.ErrInvalid)

	accounts := repo.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Reader", []string{iam.RecordReadScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role, err := repo.Create(ctx, admin, "Role", records.Change{Values: map[string]any{"name": "Reader", "key": "reader", "users": []any{map[string]any{"id": key.UserID}}}})
	if err != nil {
		t.Fatal(err)
	}
	publish := func(object string, grant records.RoleGrant) {
		t.Helper()
		grant.RoleID = role.ID
		grant.Action = "read"
		if err := repo.publishACL(ctx, admin, object, records.ObjectACL{OwnerField: "createdBy", Grants: []records.RoleGrant{grant}}); err != nil {
			t.Fatal(err)
		}
	}
	reject(api, "", "{qty}", records.ErrForbidden)
	publish("Note", records.RoleGrant{Scope: "own", Fields: []string{"qty", "deals", "deal"}, AttributeAccess: map[string]metadata.AccessLevel{"dealId": metadata.AccessNone}})
	check(api, "", "{qty}", "qty")
	noRead := api
	noRead.KeyScopes = nil
	reject(noRead, "", "{qty}", records.ErrForbidden)
	reject(api, "", "COUNT({deals})", records.ErrForbidden)
	reject(api, "Deal", "{$source.limit}", records.ErrForbidden)
	publish("Deal", records.RoleGrant{Scope: "all", Fields: []string{"price", "limit"}})
	check(api, "", "COUNT({deals})", "deals")
	check(api, "", "SUM({deals.price})", "deals.price")
	check(api, "Note", "SUM({$source.deals.price})", "$source.deals.price")
	check(api, "Deal", "{$source.limit}", "$source.limit")
	reject(api, "", "{deal.price}", records.ErrInvalid)
	reject(api, "", "SUM({deals.previous.price})", records.ErrInvalid)
	reject(api, "Note", "SUM({$source.deals.previous.price})", records.ErrInvalid)
	publish("Deal", records.RoleGrant{Scope: "all", Fields: []string{"previous"}})
	reject(api, "", "SUM({deals.price})", records.ErrInvalid)
	reject(api, "Deal", "{$source.limit}", records.ErrInvalid)
}
