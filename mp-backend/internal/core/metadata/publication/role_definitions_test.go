package publication

import (
	"maps"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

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
