package metadata

import (
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
)

// Documents written before role keys and documents shipped after the upgrade
// may be present in different layers of the same installation.
func TestRoleGroupedACLRetainsLegacyRevocations(t *testing.T) {
	factory := aclFactoryFiles(t)
	delete(factory, GeneralRoleTemplatePath)
	factory[defaultACLPath] = &fstest.MapFile{Data: []byte(`{"$ownerField":"createdBy","general":{"read":{"all":{}},"delete":{"own":{}}}}`)}
	factory["acl/files/files.json"].Data = []byte(`{"$actions":["create","read"],"general":{"read":{},"create":{}}}`)
	factory["acl/admin/storage.json"].Data = []byte(`{"$actions":["read","update"],"general":{"read":{}}}`)
	custom := sourceFiles(map[string]string{
		ObjectACLPath("Invoice"): `{"grants":{"` + GeneralRoleID + `/read/all":null}}`,
		"acl/files/files.json":   `{"grants":{"` + GeneralRoleID + `/create":null}}`,
		"acl/admin/storage.json": `{"general":{"read":null,"update":{}}}`,
	})
	c, err := Load(factory, custom)
	if err != nil {
		t.Fatal(err)
	}
	p, _ := c.ObjectACL("Invoice")
	if slices.ContainsFunc(p.Grants, func(g RoleGrant) bool { return g.RoleID == GeneralRoleID && g.Action == "read" }) || p.OwnerField != "createdBy" {
		t.Fatal(p)
	}
	a := access.Membership{Roles: map[string]bool{GeneralRoleID: true}}
	if c.AllowsResource("files", "files", "create", a) || !c.AllowsResource("files", "files", "read", a) || c.AllowsResource("admin", "storage", "read", a) || !c.AllowsResource("admin", "storage", "update", a) {
		t.Fatal("grouped resource ACL did not preserve individually revoked and granted actions")
	}
}

func TestRoleGroupedACLMatchesLegacyPublicationAndNormalization(t *testing.T) {
	factory := aclFactoryFiles(t)
	legacy := sourceFiles(map[string]string{
		ObjectACLPath("Invoice"): `{"grants":{"` + readKey + `":{"fields":["name"]},"` + deleteKey + `":null}}`,
		"acl/files/files.json":   `{"grants":{"` + roleKey + `/create":{}}}`,
		"acl/admin/storage.json": `{"grants":{"` + roleKey + `/update":{}}}`,
	})
	grouped := sourceFiles(map[string]string{
		ObjectACLPath("Invoice"): `{"sales":{"delete":{"all":null},"read":{"all":{"fields":["name"]}}}}`,
		"acl/files/files.json":   `{"sales":{"create":{}}}`,
		"acl/admin/storage.json": `{"sales":{"update":{}}}`,
	})
	roles := RoleKeys{"sales": roleKey}
	before, err := LoadWithRoleKeys(factory, legacy, roles)
	if err != nil {
		t.Fatal(err)
	}
	after, err := LoadWithRoleKeys(factory, grouped, roles)
	if err != nil || after.Digest() != before.Digest() || !after.HasSameACLOverrides(before) {
		t.Fatal("format alone changed the effective publication", err)
	}
	_, diffs, err := NormalizeOverridesWithRoleKeys(factory, legacy, roles)
	if err != nil || policyMembers(t, diffs["Invoice"]) != `{"sales":{"read":{"all":{"attributeAccess":{"amountCurrency":"none"},"fieldAccess":{"name":"none"},"fields":["name"]}}}}` {
		t.Fatal("legacy custom policy failed to normalize", string(diffs["Invoice"]), err)
	}
	grouped[ObjectACLPath("Invoice")].Data = diffs["Invoice"]
	_, diffs, err = NormalizeOverridesWithRoleKeys(factory, grouped, roles)
	if err != nil || len(diffs) != 0 {
		t.Fatal("normalization is not idempotent", diffs, err)
	}
	// Callers may reuse the map to prepare future publications.
	delete(roles, "sales")
	p, _ := after.ObjectACL("Invoice")
	written, err := after.ACLOverride("Invoice", p)
	if err != nil || string(written) != string(grouped[ObjectACLPath("Invoice")].Data) {
		t.Fatal("caller mutated the compiled key index", string(written), err)
	}
	if _, err = after.ACLOverrideWithRoleKeys("Invoice", p, roles); err == nil {
		t.Fatal("missing role key was serialized")
	}
}

func TestRoleGroupedACLRejectsAmbiguousOrUnknownReferences(t *testing.T) {
	for _, tc := range []struct{ path, body string }{
		{ObjectACLPath("Invoice"), `{"sales":{"read":{"all":{}}},"grants":{"` + readKey + `":null}}`},
		{ObjectACLPath("Invoice"), `{"missing":{"read":{"all":null}}}`},
		{ObjectACLPath("Invoice"), `{"sales":{"typo":{}}}`},
		{ObjectACLPath("Invoice"), `{"sales":{"read/all":{"all":{}}}}`},
		{ObjectACLPath("Invoice"), `{"sales":{"read":{"all/own":{}}}}`},
		{ObjectACLPath("Invoice"), `{"sales":{"read":{"bogus":null}}}`},
		{ObjectACLPath("Invoice"), `{"$actions":["read"]}`},
		{"acl/admin/storage.json", `{"sales":{"update":42}}`},
		{"acl/admin/storage.json", `{"sales":{"read/all":null}}`},
		{"acl/files/files.json", `{"sales":{"update":null}}`},
		{"acl/files/files.json", `{"$actions":["delete"]}`},
	} {
		c, err := LoadWithRoleKeys(aclFactoryFiles(t), sourceFiles(map[string]string{tc.path: tc.body}), RoleKeys{"sales": roleKey})
		if c != nil || err == nil || !strings.Contains(err.Error(), tc.path) {
			t.Errorf("%s %s => catalog=%t err=%v", tc.path, tc.body, c != nil, err)
		}
	}
	for _, roles := range []RoleKeys{
		{"sales": GeneralRoleID}, {GeneralRoleKey: roleKey}, {"sales": roleKey, "other": roleKey}, {"sales": "invalid"}, {"$invalid": roleKey}, {"grants": roleKey},
	} {
		if _, err := indexRoleKeys(roles); err == nil {
			t.Errorf("accepted ambiguous directory %v", roles)
		}
	}
}

func TestRoleGroupedFieldOverridesTrackOnlyExplicitExceptions(t *testing.T) {
	factory := aclFactoryFiles(t)
	roles := RoleKeys{"sales": roleKey}
	baseline, err := LoadWithRoleKeys(factory, nil, roles)
	if err != nil {
		t.Fatal(err)
	}
	base, _ := baseline.ObjectACL("Invoice")
	pos := slices.IndexFunc(base.Grants, func(g RoleGrant) bool { return g.RoleID == roleKey && g.Action == "read" })
	if pos < 0 {
		t.Fatal("missing factory read grant")
	}
	// The factory explicitly restricts name and leaves amount inherited.
	if v, ok := base.Grants[pos].FieldAccess["name"]; !ok || v != AccessNone {
		t.Fatal(base.Grants[pos])
	}
	for _, tc := range []struct {
		label string
		field string
		want  *AccessLevel
		raw   string
	}{
		{"restrict local field", "amount", new(AccessNone), `{"sales":{"delete":{"all":{}},"read":{"all":{"attributeAccess":{"amountCurrency":"none"},"fieldAccess":{"amount":"none","name":"none"}}}}}`},
		{"inherit locally restricted field", "amount", nil, ""},
		{"inherit factory restricted field", "name", nil, `{"sales":{"delete":{"all":{}},"read":{"all":{"attributeAccess":{"amountCurrency":"none"}}}}}`},
	} {
		t.Run(tc.label, func(t *testing.T) {
			current := baseline
			if tc.field == "amount" && tc.want == nil {
				current, err = LoadWithRoleKeys(factory, sourceFiles(map[string]string{
					ObjectACLPath("Invoice"): `{"sales":{"read":{"all":{"fieldAccess":{"amount":false}}}}}`,
				}), roles)
				if err != nil {
					t.Fatal(err)
				}
			}
			effective, _ := current.ObjectACL("Invoice")
			if tc.want != nil {
				effective.Grants[pos].FieldAccess[tc.field] = *tc.want
			} else {
				delete(effective.Grants[pos].FieldAccess, tc.field)
			}
			patch, err := current.ACLOverride("Invoice", effective)
			if err != nil || policyMembers(t, patch) != tc.raw {
				t.Fatalf("delta %s, expected %s, err=%v", patch, tc.raw, err)
			}
			// A later factory release may add an unrelated field.
			nextFactory := aclFactoryFiles(t)
			nextFactory["definition/objects/Invoice.json"].Data = []byte(`{"fields":{"amount":{"type":"currency"},"more":{"type":"short_text"}}}`)
			custom := fstest.MapFS{}
			if patch != nil {
				custom[ObjectACLPath("Invoice")] = &fstest.MapFile{Data: patch}
			}
			active, err := LoadWithRoleKeys(nextFactory, custom, roles)
			if err != nil {
				t.Fatal(err)
			}
			if _, ok := active.Definitions().Objects["Invoice"].Fields["more"]; !ok {
				t.Fatal("missing added field")
			}
			result, _ := active.ObjectACL("Invoice")
			got, exists := result.Grants[pos].FieldAccess[tc.field]
			if exists != (tc.want != nil) || tc.want != nil && got != *tc.want {
				t.Fatal("incorrect effective field access", result.Grants[pos])
			}
			if _, ok := result.Grants[pos].FieldAccess["more"]; ok {
				t.Fatal("new field gained explicit ACL")
			}
			if again, err := active.ACLOverride("Invoice", result); err != nil || policyMembers(t, again) != tc.raw {
				t.Fatalf("reopened policy saved %s, err=%v", again, err)
			}
		})
	}
}

func TestRoleGroupedACLCanRemoveSelectedAssigneeAndOwnGrant(t *testing.T) {
	factory := aclFactoryFiles(t)
	c, err := Load(factory, nil)
	if err != nil {
		t.Fatal(err)
	}
	p, _ := c.ObjectACL("Invoice")
	p.OwnerField = ""
	p.Grants = slices.DeleteFunc(p.Grants, func(grant RoleGrant) bool { return grant.Scope == "own" })
	delta, err := c.ACLOverride("Invoice", p)
	if err != nil || policyMembers(t, delta) != `{"$ownerField":null}` {
		t.Fatal("unexpected object-scoped override", string(delta), err)
	}
	next, err := Load(factory, sourceFiles(map[string]string{ObjectACLPath("Invoice"): string(delta)}))
	if err != nil {
		t.Fatal(err)
	}
	restored, _ := next.ObjectACL("Invoice")
	if restored.OwnerField != "" || !slices.Contains(restored.AvailableScopes, "own") || slices.ContainsFunc(restored.Grants, func(g RoleGrant) bool { return g.Scope == "own" }) {
		t.Fatal("removing the assignee or grant must not remove creator ownership", restored)
	}
}
