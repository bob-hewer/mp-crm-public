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

func TestProtectedSettingForConfigurableFieldTypes(t *testing.T) {
	c, err := Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	for key, typ := range c.definitions.FieldTypes {
		setting, declared := typ.Settings["protected"]
		if isAuditField(key) {
			if declared {
				t.Errorf("server-owned field %s exposes a configurable protected setting", key)
			}
			continue
		}
		if setting.Kind != "boolean" {
			t.Errorf("%s must declare a boolean protected setting", key)
		}
	}
}

func TestProtectedFieldsRequireAdditionalPermission(t *testing.T) {
	factory := aclFactoryFiles(t)
	factory["acl/admin/crm.json"].Data = []byte(`{"actions":["read"],"grants":{"` + roleKey + `/read":{}}}`)
	base, err := Load(factory, nil)
	if err != nil {
		t.Fatal(err)
	}
	actor := access.Membership{Roles: map[string]bool{roleKey: true}}
	regular, _ := base.RecordPermissions("Invoice", actor)
	if !regular.Permits("read", ScopeAll, "amount") {
		t.Fatal("unmarked field was restricted")
	}
	factory["definition/objects/Invoice.json"].Data = []byte(`{"fields":{"amount":{"type":"currency","settings":{"protected":true}}}}`)
	c, err := Load(factory, nil)
	if err != nil {
		t.Fatal(err)
	}
	if base.definitions.ACLDigest == c.definitions.ACLDigest {
		t.Fatal("protection change must invalidate replay authorizations")
	}
	restricted, _ := c.RecordPermissions("Invoice", actor)
	if !restricted.Permits("read", ScopeAll, "") || restricted.PermitsValue("read", AnyScope, "amount", "amountValue") {
		t.Fatal("check the field independently of row visibility")
	}
	admin, _ := c.RecordPermissions("Invoice", access.Membership{Administrator: true})
	if !admin.Permits("read", ScopeAll, "amount") {
		t.Fatal("human administrator lost access")
	}
	const extra = "8fd6d70f-e372-4a2c-981b-4151dd508af1"
	roles := RoleKeys{"sales": roleKey, "trusted": extra}
	custom := sourceFiles(map[string]string{ObjectACLPath("Invoice"): `{"trusted":{"protected_fields":{"all":{}}}}`})
	c, err = LoadWithRoleKeys(factory, custom, roles)
	if err != nil {
		t.Fatal(err)
	}
	alone, _ := c.RecordPermissions("Invoice", access.Membership{Roles: map[string]bool{extra: true}})
	if alone.Permits("read", AnyScope, "amount") || alone.AllowsObject("Invoice", "read") {
		t.Fatal("an additional grant cannot grant access on its own")
	}
	actor.Roles[extra] = true
	allowed, _ := c.RecordPermissions("Invoice", actor)
	if !allowed.PermitsValue("read", ScopeAll, "amount", "amountValue") || allowed.PermitsValue("read", AnyScope, "amount", "amountCurrency") || allowed.Permits("update", AnyScope, "amount") {
		t.Fatal("ordinary operation or attribute rules changed")
	}
	delete(actor.Roles, extra)
	revoked, _ := c.RecordPermissions("Invoice", actor)
	if revoked.Permits("read", AnyScope, "amount") {
		t.Fatal("retained a revoked grant")
	}
}
