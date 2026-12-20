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

func TestIdentityMembershipsNeedRoleDirectoryAndRecordGrants(t *testing.T) {
	for _, directory := range []string{"users", "roles"} {
		c, err := Load(resources.Factory(), sourceFiles(map[string]string{
			"acl/admin/" + directory + ".json": `{"general":{"read":{}}}`,
		}))
		if err != nil {
			t.Fatal(err)
		}
		actor := access.Membership{Roles: map[string]bool{GeneralRoleID: true}}
		for object, members := range map[string][]string{
			"User": {"groups", "roles"}, "Role": {"users", "groups"}, "Group": {"users", "roles"},
		} {
			d, ok := c.RecordPermissions(object, actor)
			if !ok || !d.AllowsObject(object, "read") || !d.Permits("read", ScopeAll, "name") ||
				d.AllowsObject(object, "update") || d.AllowsObject(object, "create") || d.AllowsObject(object, "delete") {
				t.Fatalf("ordinary %s access changed by %s.read", object, directory)
			}
			if object == "User" && !d.Permits("read", ScopeAll, "login") || object == "Role" && !d.Permits("read", ScopeAll, "key") {
				t.Errorf("ordinary %s field access changed", object)
			}
			admin, _ := c.RecordPermissions(object, access.Membership{Administrator: true})
			for _, field := range members {
				if got := d.Permits("read", ScopeAll, field); got != (directory == "roles") {
					t.Errorf("%s.read exposed %s.%s = %v", directory, object, field, got)
				}
				if !admin.Permits("read", ScopeAll, field) {
					t.Errorf("administrator lost %s.%s", object, field)
				}
			}
		}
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

// P0: direct and group memberships contribute to the same read ceiling.
func TestObjectOperationsRequireReadableRecords(t *testing.T) {
	factory := aclFactoryFiles(t)
	const reader = "8fd6d70f-e372-4a2c-981b-4151dd508af1"
	factory["acl/admin/crm.json"].Data = []byte(`{"actions":["read"],"grants":{"` + roleKey + `/read":{}}}`)
	custom := sourceFiles(map[string]string{ObjectACLPath("Invoice"): `{
		"FormatVersion":2,"RevisionVersion":1,"general":{},
		"sales":{"create":{"all":{}},"update":{"all":{}},"delete":{"all":{}},"comment":{"all":{}},"assign":{"all":{}}},
		"reader":{"read":{"own":{}}}
	}`})
	c, err := LoadWithRoleKeys(factory, custom, RoleKeys{"sales": roleKey, "reader": reader})
	if err != nil {
		t.Fatal(err)
	}
	actor := access.Membership{Roles: map[string]bool{roleKey: true}}
	closed, _ := c.RecordPermissions("Invoice", actor)
	for _, action := range []string{"create", "update", "delete", "comment"} {
		if closed.AllowsObject("Invoice", action) || closed.Scopes(action) != 0 {
			t.Errorf("granted %s without read", action)
		}
	}
	actor.Roles[reader] = true
	own, _ := c.RecordPermissions("Invoice", actor)
	if own.AllowsObject("Invoice", "assign") {
		t.Fatal("assignment without an assignee or group")
	}
	if !own.AllowsObject("Invoice", "create") || !own.Permits("create", ScopeAll|ScopeOwn, "amount") {
		t.Error("creator cannot create a first record")
	}
	for _, action := range []string{"update", "delete", "comment"} {
		if own.Scopes(action) != ScopeOwn || own.Permits(action, ScopeAll, "") || !own.Permits(action, ScopeAll|ScopeOwn, "") {
			t.Errorf("%s does not follow the read ceiling", action)
		}
	}
}

// P0: the upgrade must merge only deletion operations for the same role.
// Reapplying it must not reset the administrator's next change.
func TestDeleteAndRestoreShareHighestLegacyGrant(t *testing.T) {
	factory := aclFactoryFiles(t)
	factory["acl/admin/crm.json"].Data = []byte(`{"actions":["read"],"grants":{"` + roleKey + `/read":{}}}`)
	roles := RoleKeys{"sales": roleKey}
	custom := sourceFiles(map[string]string{ObjectACLPath("Invoice"): `{
		"FormatVersion":2,"RevisionVersion":1,"general":{"delete":{"own":{}}},
		"sales":{"read":{"own":{"attributeAccess":{"amountCurrency":"none"}}},
		"delete":{"own":{}},"restore":{"all":{}},"archive":{"own":{}}}
	}`})
	_, policies, err := NormalizeOverridesWithRoleKeys(factory, custom, roles)
	if err != nil {
		t.Fatal(err)
	}
	next := policies["Invoice"]
	if len(next) == 0 || policyMembers(t, next) != `{"sales":{"delete":{"all":{}},"read":{"own":{"attributeAccess":{"amountCurrency":"none"}}}}}` {
		t.Fatalf("unexpected result of merging scopes: %s", next)
	}
	custom[ObjectACLPath("Invoice")].Data = next
	c, err := LoadWithRoleKeys(factory, custom, roles)
	if err != nil {
		t.Fatal(err)
	}
	member, _ := c.RecordPermissions("Invoice", access.Membership{Roles: map[string]bool{roleKey: true}})
	for _, action := range []string{"delete", "archive", "restore"} {
		if member.Scopes(action) != ScopeOwn || member.RequiredScopes(action) != ScopeOwn || !member.Permits(action, ScopeOwn|ScopeAll, "") || member.Permits(action, ScopeAll, "") {
			t.Fatalf("inconsistent deletion scope for %s", action)
		}
	}
	_, policies, err = NormalizeOverridesWithRoleKeys(factory, custom, roles)
	if err != nil || len(policies) != 0 {
		t.Fatal("upgrade repeated", policies, err)
	}
}
