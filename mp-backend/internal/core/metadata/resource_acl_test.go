package metadata

import (
	"slices"
	"strings"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/resources"
)

func TestRecordPermissionsRequireModuleAndObject(t *testing.T) {
	for _, mode := range []struct {
		crm, tasks bool
	}{{true, true}, {true, false}, {false, true}, {false, false}} {
		grants := map[string]string{"acl/objects/Invoice.json": `{"general":{"read":{"all":null}}}`}
		for key, enabled := range map[string]bool{"crm": mode.crm, "tasks": mode.tasks} {
			if !enabled {
				grants["acl/admin/"+key+".json"] = `{"general":{"read":null}}`
			}
		}
		c, err := Load(aclFactoryFiles(t), sourceFiles(grants))
		if err != nil {
			t.Fatal(err)
		}
		for object, want := range map[string]bool{
			"Invoice": mode.crm, "Task": mode.tasks, "TaskFolder": mode.tasks, "TaskList": mode.tasks,
			"Booking": mode.tasks, "PlanningResource": mode.tasks, "ResourceSection": mode.tasks, "User": true,
		} {
			d, ok := c.RecordPermissions(object, access.Membership{Roles: map[string]bool{GeneralRoleID: true, roleKey: true}})
			if !ok || d.AllowsObject(object, "read") != want || !want && (d.Permits("update", AnyScope, "") || d.Scopes("read") != 0) {
				t.Fatal(mode, object, d)
			}
			admin, ok := c.RecordPermissions(object, access.Membership{Administrator: true})
			if !ok || !admin.AllowsObject(object, "read") {
				t.Fatal(mode, object, admin)
			}
		}
		empty, _ := c.RecordPermissions("Invoice", access.Membership{Roles: map[string]bool{GeneralRoleID: true}})
		if empty.AllowsObject("Invoice", "read") {
			t.Fatal("module entry granted record access")
		}
	}
}

func TestResourceACLFactoryActionsAndDefaultAccess(t *testing.T) {
	c, err := Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	general := map[string]bool{GeneralRoleID: true}
	for _, resource := range []string{"files", "backups", "logs"} {
		for _, action := range []string{"create", "read", "delete", "update"} {
			if got, want := c.ValidResourceAction("files", resource, action), action != "update"; got != want {
				t.Errorf("file action %s/%s exists=%t, want %t", resource, action, got, want)
			}
			want := resource == "files" && (action == "create" || action == "read")
			if got := c.AllowsResource("files", resource, action, access.Membership{Roles: general}); got != want {
				t.Errorf("General on %s/%s=%t, want %t", resource, action, got, want)
			}
			if c.AllowsResource("files", resource, action, access.Membership{}) {
				t.Error("an unassigned role grants access")
			}
		}
	}
	for _, section := range []string{"metadata", "storage", "jobs", "apiKeys", "actions", "crm", "tasks", "audit", "automations", "triggers", "webhooks", "users", "roles", "sharedFilters", "acl", "login-ip"} {
		for _, action := range []string{"create", "read", "update", "delete"} {
			want := (section == "metadata" || section == "storage") && (action == "read" || action == "update") ||
				(section == "apiKeys" || section == "actions" || section == "automations" || section == "jobs") && (action == "read" || action == "create" || action == "update") ||
				(section == "crm" || section == "tasks" || section == "audit" || section == "users" || section == "roles") && action == "read" ||
				(section == "triggers" || section == "webhooks" || section == "sharedFilters") && action == "update"
			if got := c.ValidResourceAction("admin", section, action); got != want {
				t.Errorf("admin action %s/%s exists=%t, want %t", section, action, got, want)
			}
			if c.AllowsResource("admin", section, action, access.Membership{Roles: general}) != (want && (section == "crm" || section == "tasks")) {
				t.Errorf("factory General grants admin/%s/%s", section, action)
			}
		}
	}
	for _, p := range [][3]string{{"admin", "missing", "read"}, {"records", "files", "read"}, {"files", "../admin/acl", "read"}} {
		if c.ValidResourceAction(p[0], p[1], p[2]) || c.AllowsResource(p[0], p[1], p[2], access.Membership{Roles: general}) {
			t.Errorf("unknown resource/action %+v is available", p)
		}
	}
	if got := c.ResourceRoleIDs(); !slices.Equal(got, []string{GeneralRoleID}) {
		t.Fatal("unexpected factory role references", got)
	}
}

func TestResourceACLDeltaAndPublicationDigest(t *testing.T) {
	factory := resources.Factory()
	c, err := Load(factory, nil)
	if err != nil {
		t.Fatal(err)
	}
	custom := sourceFiles(map[string]string{
		"acl/files/files.json":   `{"grants":{"` + GeneralRoleID + `/create":null,"` + GeneralRoleID + `/read":{},"` + roleKey + `/delete":{}}}`,
		"acl/files/logs.json":    `{"grants":{"` + roleKey + `/read":{}}}`,
		"acl/admin/storage.json": `{"grants":{"` + roleKey + `/read":{}}}`,
	})
	next, err := Load(factory, custom)
	if err != nil {
		t.Fatal(err)
	}
	general, assigned := map[string]bool{GeneralRoleID: true}, map[string]bool{GeneralRoleID: true, roleKey: true}
	if !next.ValidResourceAction("files", "files", "create") {
		t.Fatal("removing a grant removed an action")
	}
	for _, tc := range []struct {
		namespace, resource, action string
		roles                       map[string]bool
		want                        bool
	}{
		{"files", "files", "create", assigned, false},
		{"files", "files", "read", general, true},
		{"files", "files", "delete", assigned, true},
		{"files", "files", "delete", general, false},
		{"files", "logs", "read", assigned, true},
		{"files", "logs", "read", map[string]bool{roleKey: false}, false},
		{"admin", "storage", "read", assigned, true},
		{"admin", "storage", "read", general, false},
		{"admin", "storage", "update", assigned, false},
		{"admin", "metadata", "read", assigned, false},
	} {
		if got := next.AllowsResource(tc.namespace, tc.resource, tc.action, access.Membership{Roles: tc.roles}); got != tc.want {
			t.Errorf("%s/%s/%s for %v = %t, want %t", tc.namespace, tc.resource, tc.action, tc.roles, got, tc.want)
		}
	}
	if !slices.Equal(next.ResourceRoleIDs(), []string{GeneralRoleID, roleKey}) || !slices.Equal(c.ResourceRoleIDs(), []string{GeneralRoleID}) {
		t.Fatal("role reference set")
	}
	if c.Digest() == next.Digest() || c.Definitions().ACLDigest == next.Definitions().ACLDigest {
		t.Fatal("new resource grants must change the publication")
	}
	same, err := Load(factory, sourceFiles(map[string]string{"acl/files/files.json": `{"grants":{"` + GeneralRoleID + `/read":{}}}`}))
	if err != nil || c.Digest() != same.Digest() {
		t.Fatal("unchanged effective grants must preserve the digest", err)
	}
}

func TestResourceACLRejectsInvalidCustom(t *testing.T) {
	for _, tc := range []struct{ path, body string }{
		{"acl/files/typo.json", `{}`},
		{"acl/files/files.json", `{"actions":["update"]}`},
		{"acl/files/files.json", `{"grants":{"` + roleKey + `/update":null}}`},
		{"acl/files/files.json", `{"grants":{"not-a-role/read":{}}}`},
		{"acl/files/files.json", `{"grants":{"` + roleKey + `/read/all":{}}}`},
		{"acl/files/files.json", `{"grants":{"` + roleKey + `/read":{"scope":"all"}}}`},
		{"acl/files/files.json", `{"grants":{"` + roleKey + `/read":true}}`},
		{"acl/files/files.json", `{"grants":null}`},
		{"acl/admin/acl.json", `{"grants":{"` + roleKey + `/update":{}}}`},
		{"acl/admin/login-ip.json", `{"grants":{"` + roleKey + `/update":{}}}`},
		{"acl/admin/apiKeys.json", `{"grants":{"` + roleKey + `/delete":{}}}`},
	} {
		c, err := Load(resources.Factory(), sourceFiles(map[string]string{tc.path: tc.body}))
		if err == nil || c != nil || !strings.Contains(err.Error(), tc.path) {
			t.Errorf("%s %s => %v, %v", tc.path, tc.body, c != nil, err)
		}
	}
}
