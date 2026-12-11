package metadata

import (
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/resources"
)

// A field permission and a row scope must come from the same matching grant.
func TestFieldPermissionsFollowTheirRowScope(t *testing.T) {
	d := RecordAccess{ObjectACL: ObjectACL{Grants: []RoleGrant{
		{Action: "read", Scope: "all", Fields: []string{"name"}},
		{Action: "read", Scope: "own", Fields: []string{"amount"}, AttributeAccess: map[string]AccessLevel{"amountCurrency": AccessNone}},
	}}}
	if d.Scopes("read") != ScopeAll|ScopeOwn || d.Permits("read", ScopeAll, "amount") || !d.Permits("read", ScopeOwn|ScopeAll, "amount") {
		t.Fatal("field permissions lost their scope")
	}
	if d.PermitsValue("read", ScopeOwn, "amount", "amountCurrency") || !d.PermitsValue("read", ScopeOwn, "amount", "amountValue") {
		t.Fatal("attribute overrides lost their field grant")
	}
}
func TestAdministratorUsesOnlyPublishedResourceActions(t *testing.T) {
	c, err := Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	admin := access.Membership{Administrator: true}
	if !c.AllowsResource("files", "backups", "read", admin) || c.AllowsResource("files", "files", "update", admin) || c.AllowsResource("files", "missing", "read", admin) {
		t.Fatal("administrator access must respect the published resource and action")
	}
	d, ok := c.RecordPermissions("Role", admin)
	if !ok || !d.AllowsObject("Role", "update") || d.AllowsObject("User", "create") {
		t.Fatal("unexpected system-object access")
	}
}
