package metadata_test

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"reflect"
	"slices"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestCompiledCatalogStableIdentity(t *testing.T) {
	serialize := func(roles metadata.RoleKeys) []byte {
		c, err := metadata.LoadWithRoleKeys(resources.Factory(), nil, roles)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := c.CompiledBytes()
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	first := serialize(nil)
	if !bytes.Equal(first, serialize(nil)) {
		t.Fatal("different cache payload for unchanged installation")
	}
	if bytes.Equal(first, serialize(metadata.RoleKeys{"sales": "4280465d-fda1-45e7-b180-34ee799aaa68"})) {
		t.Fatal("cache cannot distinguish different role identities")
	}
}

func TestCompiledCatalogRuntime(t *testing.T) {
	roles := metadata.RoleKeys{"sales": "4280465d-fda1-45e7-b180-34ee799aaa68"}
	c, err := metadata.LoadWithRoleKeys(resources.Factory(), metadata.Documents{
		"definition/objects/Invoice.json": []byte(`{"settings":{"searchFields":["memo"],"allowCreateManual":false},"fields":{"memo":{"type":"short_text"},"x":{"type":"integer"},"total":{"type":"expression","settings":{"expressionTemplate":{"source":"{x} + 1"}}},"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`),
		"acl/admin/crm.json":              []byte(`{"sales":{"read":{}}}`),
		"acl/files/files.json":            []byte(`{"sales":{"delete":{}}}`),
		"acl/objects/Invoice.json":        []byte(`{"sales":{"read":{"all":{"fields":[]}}}}`),
	}, roles)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := c.CompiledBytes()
	if err != nil {
		t.Fatal(err)
	}
	hash := fmt.Sprintf("%x", sha256.Sum256(raw))
	compiler := metadata.Compiler{}
	restored := compiler.LoadCompiled(raw, c.Digest(), hash, roles)
	if restored == nil {
		t.Fatal("rejected current catalog")
	}
	if restored.Digest() != c.Digest() || !reflect.DeepEqual(restored.ManagerEditView(), c.ManagerEditView()) {
		t.Fatal("changed manager projection")
	}
	if _, ok := restored.Computation("Invoice", "total"); !ok || !slices.Equal(restored.SearchFields("Invoice"), []string{"memo"}) || !restored.IsFactoryCatalog(metadata.FieldCatalogID("Task", "priority")) {
		t.Fatal("lost expression, search fields or protected catalog")
	}
	membership := access.Membership{Roles: map[string]bool{roles["sales"]: true}}
	policy, _ := restored.RecordPermissions("Invoice", membership)
	if !restored.AllowsResource("files", "files", "delete", membership) || policy.Permits("read", metadata.AnyScope, "memo") || !policy.Permits("read", metadata.AnyScope, "") {
		t.Fatal("changed file or record permissions")
	}
}

func TestCompiledCatalogRequiresExactPayloadAndCurrentRoles(t *testing.T) {
	roles := metadata.RoleKeys{"sales": "4280465d-fda1-45e7-b180-34ee799aaa68"}
	c, err := metadata.LoadWithRoleKeys(resources.Factory(), nil, roles)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := c.CompiledBytes()
	if err != nil {
		t.Fatal(err)
	}
	hash := fmt.Sprintf("%x", sha256.Sum256(raw))
	compiler := metadata.Compiler{}
	// Appending whitespace preserves every decoded value including the
	// catalog digest. Only the SQL checksum can detect the substitution.
	if compiler.LoadCompiled(append(bytes.Clone(raw), ' '), c.Digest(), hash, roles) != nil {
		t.Fatal("accepted different bytes under the same revision")
	}
	roles["sales"] = "3ed1113c-aa75-41e7-8a87-e2a77d7527ae"
	if compiler.LoadCompiled(raw, c.Digest(), hash, roles) != nil {
		t.Fatal("accepted a cache entry bound to an obsolete role")
	}
}
