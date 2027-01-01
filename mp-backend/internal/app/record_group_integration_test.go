package app

import (
	"fmt"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Exercise the same catalog from configuration, membership commands and a
// live API key. The direct read grant survives loss of both inherited grants.
func TestGroupPolicyThroughBrowserAndAPI(t *testing.T) {
	server := newRecordTestServer(t)
	web := server.web
	api, key := web.issueRecordKey()
	type body = map[string]any
	var catalog struct{ Revision string }
	const manager = "/api/web/admin/metadata"
	web.call("GET", manager, nil, 200, &catalog)
	web.call("POST", manager, body{"revision": catalog.Revision, "objects": body{"Order": body{
		"fields":   body{"amount": body{"type": "integer"}},
		"settings": body{"groupEnabled": true},
	}}}, 200, nil)
	create := func(object string, values body) records.Row {
		t.Helper()
		var row records.Row
		web.call("POST", web.recordsPath(object), body{"values": values}, 201, &row)
		return row
	}
	refs := func(id string) []body { return []body{{"id": id}} }
	direct := create("Role", body{"name": "Titles", "key": "titles", "users": refs(key.UserID)})
	inherited := create("Role", body{"name": "Prices", "key": "prices"})
	web.grantRole("titles", func(def *metadata.RoleTemplate) { def.Admin["crm"]["read"] = true }, nil)
	const aclPath = "/api/web/admin/acl/Order"
	var policy metadata.ACLView
	web.call("GET", aclPath, nil, 200, &policy)
	grants := append(policy.Grants,
		records.RoleGrant{RoleID: direct.ID, Action: "read", Scope: "all", Fields: []string{"name"}},
		records.RoleGrant{RoleID: inherited.ID, Action: "read", Scope: "group", Fields: []string{"amount"}})
	web.call("PUT", aclPath, body{"revision": policy.Revision, "ownerField": policy.OwnerField, "groupField": "group", "grants": grants}, 204, nil)
	group := func(name string) records.Row {
		return create("Group", body{"name": name, "users": refs(key.UserID), "roles": refs(inherited.ID)})
	}
	first, second := group("Sales"), group("Marketing")
	shared := create("Order", body{"name": "Shared", "amount": 70, "group": []body{{"id": first.ID}, {"id": second.ID}}})
	create("Order", body{"name": "Other", "amount": 90})
	check := func(prices bool) {
		t.Helper()
		var page records.QueryPage
		api.call("POST", api.recordsPath("Order")+"/query", body{"includeTotal": true}, 200, &page)
		if page.Total == nil || *page.Total != 2 || len(page.Items) != 2 {
			t.Fatal(page)
		}
		for _, row := range page.Items {
			_, amount := row.Values["amount"]
			if row.Values["name"] == nil || amount != (prices && row.ID == shared.ID) {
				t.Fatal(row)
			}
		}
		row := api.get("Order", shared.ID)
		if _, ok := row.Values["amount"]; ok != prices {
			t.Fatal(row)
		}
	}
	check(true)
	for _, g := range []records.Row{first, second} {
		path := fmt.Sprintf("%s/%s/relations/users/User/%s?version=%d", web.recordsPath("Group"), g.ID, key.UserID, web.get("Group", g.ID).Version)
		web.call("DELETE", path, nil, 204, nil)
		check(g.ID == first.ID)
	}
}
