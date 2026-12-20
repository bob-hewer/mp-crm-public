package publication

import (
	"maps"
	"reflect"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestDelegatedRoleUpgrade(t *testing.T) {
	factory := resources.Factory()
	c, err := metadata.Load(factory, nil)
	if err != nil {
		t.Fatal(err)
	}
	role, err := metadata.ReadGeneralRoleTemplate(factory)
	if err != nil {
		t.Fatal(err)
	}
	role.Admin["jobs"]["create"] = false
	role.Admin["metadata"]["read"] = true
	for _, resource := range []string{"users", "roles", "sharedFilters"} {
		delete(role.Admin, resource)
	}
	next := upgradeDelegatedRole(c, role, role)
	if err := c.ValidateRoleResources(next); err != nil {
		t.Fatal(err)
	}
	if next.Admin["jobs"]["create"] || !next.Admin["metadata"]["read"] || next.Admin["metadata"]["update"] {
		t.Fatal("migration changed existing decisions", next.Admin)
	}
	for resource, action := range map[string]string{"users": "read", "roles": "read", "sharedFilters": "update"} {
		if !maps.Equal(next.Admin[resource], map[string]bool{action: false}) || role.Admin[resource] != nil {
			t.Fatal(resource, role.Admin, next.Admin)
		}
		next.Admin[resource][action] = true
	}
	if again := upgradeDelegatedRole(c, role, next); !reflect.DeepEqual(again, next) {
		t.Fatal("migration overrode explicit grants", again.Admin)
	}
}

func TestWorkspaceRoleUpgrade(t *testing.T) {
	for _, manager := range []bool{false, true} {
		role, err := metadata.ReadGeneralRoleTemplate(resources.Factory())
		if err != nil {
			t.Fatal(err)
		}
		delete(role.Admin, "actions")
		delete(role.Admin, "crm")
		delete(role.Admin, "tasks")
		role.Admin["apiKeys"] = map[string]bool{"update": manager}
		next, grant := upgradeWorkspaceRole(role, !manager)
		if !next.Admin["crm"]["read"] || !next.Admin["tasks"]["read"] ||
			!maps.Equal(next.Admin["actions"], map[string]bool{"read": false, "create": false, "update": false}) ||
			!maps.Equal(next.Admin["apiKeys"], map[string]bool{"read": manager, "create": manager, "update": manager}) ||
			!maps.Equal(grant.Admin["apiKeys"], map[string]bool{"read": !manager, "create": !manager, "update": manager}) ||
			len(role.Admin["apiKeys"]) != 1 || role.Admin["tasks"] != nil {
			t.Fatal(role.Admin, next.Admin)
		}
		next.Admin["tasks"]["read"] = false
		next.Admin["apiKeys"]["create"] = false
		again, _ := upgradeWorkspaceRole(next, true)
		if again.Admin["tasks"]["read"] || again.Admin["apiKeys"]["create"] {
			t.Fatal("overrode a deliberate revocation", again.Admin)
		}
	}
}

func TestNewSettingsSubsectionInherits(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	role := c.EmptyRoleDefinition()
	role.Settings["schema"] = metadata.SectionAccess{Read: true, Update: true, DenyUpdate: []string{"metadata"}}
	role.Admin["metadata"]["read"] = true
	delete(role.Admin, "catalogs")
	next := upgradeDelegatedRole(c, role, role)
	if !next.Admin["catalogs"]["read"] || !next.Admin["catalogs"]["update"] || next.Admin["metadata"]["update"] {
		t.Fatal("new subsection failed to inherit or altered a sibling", next.Admin)
	}
}
