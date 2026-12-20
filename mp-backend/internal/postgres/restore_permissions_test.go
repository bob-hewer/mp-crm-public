package postgres

import (
	"reflect"
	"slices"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

func TestRestoreArchiveTaskFolderPermissions(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	type obj = map[string]any
	admin, common, editor := records.NewID(), records.NewID(), records.NewID()
	row := func(id string, values obj) obj {
		values["record_id"] = id
		return obj{"identity": obj{"id": id, "created_by_user_id": admin}, "values": values, "relations": obj{}}
	}
	folder, list := records.NewID(), records.NewID()
	folderRow, listRow := row(folder, obj{"name": "Team"}), row(list, obj{"name": "Private", "isPrivate": true})
	edge := func(from, to string) []any { return []any{obj{"source_id": from, "target_id": to}} }
	folderRow["relations"] = obj{"owner": edge(folder, admin)}
	listRow["relations"] = obj{"owner": edge(list, admin), "folder": edge(list, folder)}
	archive := migrationArchive(t, obj{
		"records:TaskListFolder": obj{folder: folderRow},
		"records:TaskList":       obj{list: listRow},
		"entity:TaskList":        obj{"key": "TaskList", "formatVersion": 2, "serviceManaged": true, "access": obj{"ownerField": "owner"}},
		"records:User":           obj{admin: row(admin, obj{"displayName": "Owner", "isSystemAdministrator": true})},
		"records:Role":           obj{common: row(common, obj{"name": "Everyone", "systemKey": "common"}), editor: row(editor, obj{"name": "Editor"})},
		"entity:TaskListFolder":  obj{"key": "TaskListFolder", "formatVersion": 2, "serviceManaged": true, "access": obj{"ownerField": "owner"}},
		"access": obj{
			"access_role_permission/1":  obj{"role_id": common, "object_key": "$admin.tasks", "action": "read", "scope": "all"},
			"access_role_permission/2":  obj{"role_id": common, "object_key": "*", "action": "read", "scope": "all"},
			"access_role_permission/3":  obj{"role_id": common, "object_key": "TaskListFolder", "action": "read", "scope": "denied", "field_key": "position"},
			"access_role_permission/4":  obj{"role_id": editor, "object_key": "TaskListFolder", "action": "update", "scope": "all"},
			"access_role_permission/5":  obj{"role_id": editor, "object_key": "TaskListFolder", "action": "delete", "scope": "own"},
			"access_role_permission/6":  obj{"role_id": editor, "object_key": "$admin.actions", "action": "create", "scope": "all"},
			"access_role_permission/7":  obj{"role_id": common, "object_key": "$admin.apiKeys", "action": "read", "scope": "all"},
			"access_role_permission/8":  obj{"role_id": editor, "object_key": "$admin.audit", "action": "read", "scope": "all"},
			"access_role_permission/9":  obj{"role_id": editor, "object_key": "$admin.jobs", "action": "create", "scope": "all"},
			"access_role_permission/10": obj{"role_id": editor, "object_key": "$admin.automations", "action": "update", "scope": "all"},
			"access_role_permission/11": obj{"role_id": editor, "object_key": "$admin.webhooks", "action": "update", "scope": "all"},
			"access_role_permission/12": obj{"role_id": editor, "object_key": "$admin.triggers", "action": "update", "scope": "all"},
			"access_role_permission/13": obj{"role_id": editor, "object_key": "$admin.users", "action": "read", "scope": "all"},
			"access_role_permission/14": obj{"role_id": common, "object_key": "$admin.roles", "action": "read", "scope": "all"},
			"access_role_permission/15": obj{"role_id": editor, "object_key": "$admin.settings", "action": "read", "scope": "all"},
			"access_role_permission/16": obj{"role_id": editor, "object_key": "$admin.sharedFilters", "action": "update", "scope": "all"},
			"access_role_permission/18": obj{"role_id": editor, "object_key": "$admin.apiKeys", "action": "create", "scope": "all"},
			"access_role_permission/17": obj{"role_id": common, "object_key": "$admin.jobs", "action": "update", "scope": "all"},
		},
	})
	process := func(digest string) (transfer.Review, error) {
		return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
	}
	preview, err := process("")
	if err != nil || len(preview.Warnings) != 0 || f.catalog.Snapshot().Digest() != f.base {
		t.Fatal(err, preview.Warnings)
	}
	done, err := process(preview.Digest)
	if err != nil || done.Revision == f.base || !slices.Equal(done.Warnings, preview.Warnings) {
		t.Fatal(err, done.Warnings)
	}
	beforeRestart, _ := f.catalog.Snapshot().RecordACL("TaskFolder", map[string]bool{metadata.GeneralRoleID: true})
	if len(beforeRestart.Grants) != 9 {
		t.Fatal("General must be applied during restore", beforeRestart)
	}
	f.launch(t)
	cat := f.catalog.Snapshot()
	for role, expected := range map[string]map[string][]string{
		metadata.GeneralRoleID: {"tasks": {"read"}, "apiKeys": {"read"}, "roles": {"read"}, "groups": {"read"}, "jobs": {"read", "create", "update"}},
		editor:                 {"apiKeys": {"read", "create", "update"}, "actions": {"read", "create", "update"}, "audit": {"read"}, "jobs": {"read", "create", "update"}, "automations": {"read", "create", "update"}, "triggers": {"update"}, "webhooks": {"update"}, "users": {"read"}, "metadata": {"read"}, "sharedFilters": {"update"}},
	} {
		member := access.Membership{Roles: map[string]bool{role: true}}
		for _, resource := range []string{"tasks", "crm", "apiKeys", "outgoing", "actions", "audit", "jobs", "automations", "triggers", "webhooks", "users", "roles", "groups", "metadata", "storage", "sharedFilters"} {
			for _, action := range []string{"read", "create", "update"} {
				if cat.AllowsResource("admin", resource, action, member) != slices.Contains(expected[resource], action) {
					t.Fatal(role, resource, action)
				}
			}
		}
	}
	general, ok := cat.RoleDefinition(metadata.GeneralRoleKey)
	if !ok || !general.Admin["tasks"]["read"] || general.Admin["crm"]["read"] || !general.Admin["apiKeys"]["read"] {
		t.Fatal(general.Admin)
	}
	// A field restriction in the archive must not override the release's
	// General grants. The migrated object's ownership still applies.
	generalRoles := map[string]bool{metadata.GeneralRoleID: true}
	factory, _ := cat.RecordACL("User", generalRoles)
	read, ok := cat.RecordACL("TaskFolder", generalRoles)
	if !ok || read.OwnerField != "owner" || len(factory.Grants) != 9 || !reflect.DeepEqual(read.Grants, factory.Grants) {
		t.Fatal(read)
	}
	write, ok := cat.RecordACL("TaskFolder", map[string]bool{editor: true})
	if !ok || len(write.Grants) != 2 || write.OwnerField != "owner" {
		t.Fatal(write)
	}
	for _, g := range write.Grants {
		if map[string]string{"delete": "own", "update": "all"}[g.Action] != g.Scope {
			t.Fatal(g)
		}
	}
	for key, id := range map[string]string{"TaskFolder": folder, "TaskList": list} {
		got, err := f.repo.Get(ctx, f.actor, key, id)
		if err != nil || got.Values["ownerId"] != f.actor.SubjectID {
			t.Fatal(key, err, got.Values)
		}
	}
}
