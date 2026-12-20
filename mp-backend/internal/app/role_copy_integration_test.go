package app

import (
	"encoding/json"
	"reflect"
	"slices"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func assertEmptyRole(t *testing.T, role metadata.RoleInspection) {
	t.Helper()
	for object, policy := range role.Policies {
		if len(policy.Grants) != 0 {
			t.Fatalf("new role grants access to %s", object)
		}
	}
	for action, scope := range role.Definition.Objects.Actions {
		if scope != "none" {
			t.Fatalf("new role has a default grant for %s", action)
		}
	}
	for _, resources := range []map[string]map[string]bool{role.Definition.Admin, role.Definition.Files} {
		for resource, actions := range resources {
			for action, allowed := range actions {
				if allowed {
					t.Fatalf("new role grants %s on %s", action, resource)
				}
			}
		}
	}
	if len(role.Definition.DeniedBookingResources) != 0 {
		t.Fatal("new role inherited booking exceptions")
	}
}

// P0. Exercise role creation through the administrator's session, checking
// both the independently editable permission snapshot and the role record.
func checkRoleCopy(t *testing.T, admin, member browserIAMClient, csrf, memberCSRF, userID string) {
	t.Helper()
	const roles = "/api/web/admin/acl/roles/"
	inspect := func(key string) metadata.RoleInspection {
		t.Helper()
		var view metadata.RoleInspection
		admin.call("GET", roles+key, "", nil, 200, &view)
		return view
	}
	body := func(v any) []byte {
		t.Helper()
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	general := inspect("general")
	request := body(map[string]string{"name": "Managers", "key": "managers", "revision": general.Revision})
	member.call("POST", roles+"general/copy", memberCSRF, request, 403, nil)
	admin.call("POST", roles+"general/copy", "", request, 403, nil)
	admin.call("POST", roles+"general/copy", csrf, body(map[string]any{
		"name": "Managers", "key": "managers", "revision": general.Revision, "users": []string{userID},
	}), 400, nil)
	admin.call("GET", roles+"managers", "", nil, 404, nil)
	var saved struct{ ID string }
	admin.call("POST", roles+"general/copy", csrf, request, 201, &saved)
	copied := inspect("managers")
	if !records.ValidID(saved.ID) || copied.RoleID != saved.ID || copied.RoleID == general.RoleID {
		t.Fatal("role copy has no independent identity")
	}
	var duplicate struct{ Error string }
	admin.call("POST", roles+"general/copy", csrf, body(map[string]string{
		"name": "Duplicate", "key": "managers", "revision": copied.Revision,
	}), 409, &duplicate)
	if duplicate.Error != "role_key_taken" || inspect("managers").Revision != copied.Revision {
		t.Fatal("duplicate key was not distinguished from a stale revision")
	}
	var record records.Row
	admin.call("GET", "/api/web/records/Role/"+saved.ID, "", nil, 200, &record)
	assertLinks(t, record, "users", nil)
	assertLinks(t, record, "groups", nil)
	if record.Values["name"] != "Managers" || record.Values["key"] != "managers" {
		t.Fatal("incorrect copied name or key")
	}
	checkCopiedPermissions(t, general, copied)
	if after := inspect("general"); !reflect.DeepEqual(general.Policies, after.Policies) || !reflect.DeepEqual(general.Definition, after.Definition) {
		t.Fatal("copy changed General")
	}

	// Grant direct and group membership to the source only. Also change a
	// field, an attribute, module access, file grants and a booking exception.
	type doc = map[string]any
	const recordsPath = "/api/web/records/"
	admin.call("PATCH", recordsPath+"Role/"+saved.ID, csrf, body(doc{"version": record.Version, "values": doc{"users": []doc{{"id": userID}}}}), 200, nil)
	var group, resource records.Row
	admin.call("POST", recordsPath+"Group", csrf, body(doc{"values": doc{"name": "Managers", "roles": []doc{{"id": saved.ID}}}}), 201, &group)
	admin.call("POST", recordsPath+"PlanningResource", csrf, body(doc{"values": doc{
		"name": "Room", "kind": "place", "capacity": 1, "timeZone": "UTC",
	}}), 201, &resource)
	var original records.Row
	admin.call("GET", recordsPath+"Role/"+saved.ID, "", nil, 200, &original)
	assertLinks(t, original, "groups", map[string]string{group.ID: "Managers"})
	if users, ok := original.Values["users"].([]any); !ok || len(users) != 1 {
		t.Fatal("missing direct assignment on source")
	}
	copied.Definition.Admin["crm"]["read"] = false
	copied.Definition.Settings["schema"] = metadata.SectionAccess{Read: true, DenyRead: []string{"catalogs", "localization"}}
	copied.Definition.Files["files"]["create"] = false
	copied.Definition.DeniedBookingResources = []string{resource.ID}
	admin.call("PUT", roles+"managers", csrf, body(doc{"revision": copied.Revision, "definition": copied.Definition,
		"policies": map[string][]metadata.RoleGrant{"ProjectSite": {
			{RoleID: saved.ID, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"name": metadata.AccessOwn},
				AttributeAccess: map[string]metadata.AccessLevel{"title": metadata.AccessNone}},
			{RoleID: saved.ID, Action: "update", Scope: "own", Fields: []string{"name"}},
		}, "Task": {}}}), 204, nil)
	managers := inspect("managers")
	copyRequest := doc{"name": "Delegates", "key": "delegates", "revision": copied.Revision}
	admin.call("POST", roles+"managers/copy", csrf, body(copyRequest), 409, nil)
	admin.call("GET", roles+"delegates", "", nil, 404, nil)
	copyRequest["revision"] = managers.Revision
	var result struct{ ID string }
	admin.call("POST", roles+"managers/copy", csrf, body(copyRequest), 201, &result)
	delegates := inspect("delegates")
	checkCopiedPermissions(t, managers, delegates)
	var untouched, fresh records.Row
	admin.call("GET", recordsPath+"Role/"+saved.ID, "", nil, 200, &untouched)
	if !reflect.DeepEqual(original, untouched) {
		t.Fatal("copy changed source role or assignments")
	}
	admin.call("GET", recordsPath+"Role/"+result.ID, "", nil, 200, &fresh)
	assertLinks(t, fresh, "users", nil)
	assertLinks(t, fresh, "groups", nil)
	managers.Revision = delegates.Revision
	managers.Definition.Admin["crm"]["read"] = true
	managers.Definition.DeniedBookingResources = nil
	admin.call("PUT", roles+"managers", csrf, body(doc{"revision": managers.Revision, "definition": managers.Definition,
		"policies": map[string][]metadata.RoleGrant{"ProjectSite": {}}}), 204, nil)
	after := inspect("delegates")
	if !reflect.DeepEqual(delegates.Definition, after.Definition) || !reflect.DeepEqual(delegates.Policies, after.Policies) {
		t.Fatal("source edits propagated to an independent copy")
	}
	// The source still has an ACL document after deletion. Its active row
	// must be rechecked inside the publication transaction. Reusing the same
	// name and key proves a rejected copy left no role or pending publication.
	admin.call("POST", recordsPath+"Role/"+fresh.ID+"/archive", csrf, body(doc{"version": fresh.Version}), 204, nil)
	retry := body(doc{"name": "Available", "key": "available", "revision": after.Revision})
	admin.call("POST", roles+"delegates/copy", csrf, retry, 404, nil)
	admin.call("GET", roles+"available", "", nil, 404, nil)
	admin.call("POST", roles+"general/copy", csrf, retry, 201, nil)
	checkCopiedPermissions(t, general, inspect("available"))
}

func checkCopiedPermissions(t *testing.T, source, target metadata.RoleInspection) {
	t.Helper()
	// The legacy defaults in objects are never a grant on future objects.
	if !reflect.DeepEqual(source.Definition.Admin, target.Definition.Admin) ||
		!reflect.DeepEqual(source.Definition.Settings, target.Definition.Settings) ||
		!reflect.DeepEqual(source.Definition.Files, target.Definition.Files) ||
		!reflect.DeepEqual(source.Definition.DeniedBookingResources, target.Definition.DeniedBookingResources) ||
		len(source.Policies) != len(target.Policies) {
		t.Fatal("copied role differs from effective source settings")
	}
	for object, policy := range source.Policies {
		got := target.Policies[object]
		got.Grants = slices.Clone(got.Grants)
		for i, grant := range got.Grants {
			if grant.RoleID != target.RoleID {
				t.Fatal("copy contains grants for a different role", object)
			}
			got.Grants[i].RoleID = source.RoleID
		}
		if !reflect.DeepEqual(got, policy) {
			t.Fatal("role copy changed grants or exceptions on", object)
		}
	}
}
