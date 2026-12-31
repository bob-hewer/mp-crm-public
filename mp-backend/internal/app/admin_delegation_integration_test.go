package app

import (
	"context"
	"encoding/json"
	"fmt"

	"slices"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func testDelegatedSettings(t *testing.T, admin, member browserIAMClient, publish func(context.Context) error) {
	t.Helper()
	const (
		manager = "/api/web/admin/metadata"
		acl     = "/api/web/admin/acl/User"
		unblock = "/api/web/admin/iam/login-ip/reset"
		keys    = "/api/web/admin/api-keys"
		roles   = "/api/web/records/Role"
	)
	var operator, subject struct{ SubjectID, CSRFToken string }
	admin.call("GET", "/api/web/iam/session", "", nil, 200, &operator)
	member.call("GET", "/api/web/iam/session", "", nil, 200, &subject)
	change := func(revision string) []byte {
		return []byte(fmt.Sprintf(`{"revision":%q,"objects":{"DelegatedNote":{"fields":{"label":{"type":"short_text"}}}}}`, revision))
	}
	const delegate = "/api/web/admin/acl/roles/settingsDelegate"
	setAccess := func(schema, keys metadata.SectionAccess) {
		t.Helper()
		var view metadata.RoleInspection
		admin.call("GET", delegate, "", nil, 200, &view)
		view.Definition.Settings["schema"] = schema
		view.Definition.Settings["integrations"] = keys
		raw, err := json.Marshal(view.RoleView)
		if err != nil {
			t.Fatal(err)
		}
		admin.call("PUT", delegate, operator.CSRFToken, raw, 204, nil)
	}
	read := metadata.SectionAccess{Read: true, DenyRead: []string{"catalogs", "localization"}}
	edit := read
	edit.Update = true
	keyRead := metadata.SectionAccess{Read: true, DenyRead: []string{"outgoing"}}
	keyEdit := keyRead
	keyEdit.Update = true
	none := metadata.SectionAccess{}
	const keyRequest = `{"name":"Delegated browser key","scopes":["records:read"]}`
	issue := func(member browserIAMClient, status int, response any) {
		member.t.Helper()
		member.call("POST", keys, subject.CSRFToken, []byte(keyRequest), status, response)
	}

	// Keep General for ordinary records. A separate editable role controls
	// delegated permissions for both direct and group membership.
	admin.call("POST", roles, operator.CSRFToken, []byte(fmt.Sprintf(`{"values":{"name":"Ordinary member","key":"ordinaryMember","users":[{"id":%q}]}}`, subject.SubjectID)), 201, nil)
	const general = roles + "/" + metadata.GeneralRoleID
	var role records.Row
	admin.call("GET", general, "", nil, 200, &role)
	admin.call("PUT", fmt.Sprintf("%s/relations/users/User/%s?version=%d", general, subject.SubjectID, role.Version), operator.CSRFToken, nil, 200, nil)
	admin.call("POST", roles, operator.CSRFToken, []byte(`{"values":{"name":"Settings delegate","key":"settingsDelegate"}}`), 201, &role)
	link := roles + "/" + role.ID + "/relations/users/User/" + subject.SubjectID
	var assigned records.Row
	admin.call("PUT", fmt.Sprintf("%s?version=%d", link, role.Version), operator.CSRFToken, nil, 200, &assigned)
	member.call("GET", manager, "", nil, 403, nil)
	issue(member, 403, nil)
	setAccess(read, none)
	var view metadata.ManagerView
	member.call("GET", manager, "", nil, 200, &view)
	member.call("POST", manager, subject.CSRFToken, change(view.Revision), 403, nil)
	issue(member, 403, nil)

	setAccess(edit, keyRead)
	member.call("GET", keys, "", nil, 200, nil)
	member.call("GET", "/api/web/admin/environment", "", nil, 403, nil)
	member.call("PUT", "/api/web/admin/environment", subject.CSRFToken, []byte(`{}`), 403, nil)
	issue(member, 403, nil)
	setAccess(edit, keyEdit)
	member.call("GET", manager, "", nil, 200, &view)
	var saved struct{ Revision string }
	member.call("POST", manager, subject.CSRFToken, change(view.Revision), 200, &saved)
	if saved.Revision == "" || saved.Revision == view.Revision {
		t.Fatal("delegated schema save returned no new revision")
	}
	var note records.Row
	member.call("POST", "/api/web/records/DelegatedNote", subject.CSRFToken, []byte(`{"values":{"name":"Test","label":"Written after delegated publication"}}`), 201, &note)
	if note.Values["label"] != "Written after delegated publication" {
		t.Fatal("delegated schema save did not create its field")
	}
	direction := []byte(fmt.Sprintf(`{"revision":%q,"objects":{"Task":{"settings":{"kanbanColumns":[{"field":"status","key":"open","disabledTargets":["completed"]}]}}}}`, saved.Revision))
	member.call("POST", manager+"/preview", subject.CSRFToken, direction, 403, nil)
	member.call("POST", manager, subject.CSRFToken, direction, 403, nil)

	// A delegated manager can edit the label without changing the additional
	// grant requirement. Both the preview and the save must reject omission.
	protection := func(revision, label string) []byte {
		return []byte(fmt.Sprintf(`{"revision":%q,"objects":{"DelegatedNote":{"fields":{"label":{"type":"short_text","settings":{"protected":true,"label":%q}}}}}}`, revision, label))
	}
	checkProtection := func(v metadata.ManagerView, admin, templates bool) {
		t.Helper()
		var field, template []metadata.ManagerProperty
		for _, obj := range v.Objects {
			if obj.Key == "DelegatedNote" {
				for _, f := range obj.Fields {
					if f.Key == "label" {
						field = f.Properties
					}
				}
			}
		}
		check := func(props []metadata.ManagerProperty) {
			t.Helper()
			for _, p := range props {
				if p.Path == "/settings/protected" {
					if p.Editable != admin {
						t.Fatalf("protected setting editable=%t, administrator=%t", p.Editable, admin)
					}
					return
				}
			}
			t.Fatal("missing protected setting")
		}
		check(field)
		if templates {
			for _, typ := range v.FieldTypes {
				if typ.Key == "short_text" {
					template = typ.Properties
				}
			}
			check(template)
		}
	}
	proposed := protection(saved.Revision, "Passport")
	member.call("POST", manager+"/preview", subject.CSRFToken, proposed, 403, nil)
	member.call("POST", manager, subject.CSRFToken, proposed, 403, nil)
	var preview metadata.ManagerView
	admin.call("POST", manager+"/preview", operator.CSRFToken, proposed, 200, &preview)
	checkProtection(preview, true, false)
	admin.call("POST", manager, operator.CSRFToken, proposed, 200, &saved)
	member.call("GET", manager, "", nil, 200, &view)
	checkProtection(view, false, true)
	member.call("POST", manager, subject.CSRFToken, change(view.Revision), 403, nil)
	edits := protection(view.Revision, "Document number")
	member.call("POST", manager+"/preview", subject.CSRFToken, edits, 200, &preview)
	checkProtection(preview, false, false)
	member.call("POST", manager, subject.CSRFToken, edits, 200, &saved)
	admin.call("POST", manager, operator.CSRFToken, change(saved.Revision), 200, nil)

	var key iam.RecordKeyGrant
	issue(member, 201, &key)
	if !records.ValidID(key.ID) || !records.ValidID(key.UserID) || key.UserID == subject.SubjectID || key.Token == "" {
		t.Fatal("expected a separate API user")
	}
	member.call("DELETE", keys+"/"+key.ID, subject.CSRFToken, nil, 204, nil)

	member.call("GET", acl, "", nil, 403, nil)
	member.call("PUT", acl, subject.CSRFToken, []byte(`{"grants":[]}`), 403, nil)
	member.call("POST", unblock, subject.CSRFToken, []byte(`{"ip":"192.0.2.77"}`), 403, nil)
	member.call("DELETE", fmt.Sprintf("%s?version=%d", link, assigned.Version), subject.CSRFToken, nil, 403, nil)

	setAccess(read, keyEdit)
	member.call("GET", manager, "", nil, 200, &view)
	member.call("POST", manager, subject.CSRFToken, change(view.Revision), 403, nil)
	// The other direct role cannot retain either resource grant after removal
	// of the delegate role. The browser continues to use the original session.
	admin.call("DELETE", fmt.Sprintf("%s?version=%d", link, assigned.Version), operator.CSRFToken, nil, 204, nil)
	member.call("GET", manager, "", nil, 403, nil)
	issue(member, 403, nil)

	// Membership through a group uses the same policy and does not make the user an administrator.
	group := []byte(fmt.Sprintf(`{"values":{"name":"Settings readers","users":[{"id":%q}],"roles":[{"id":%q}]}}`, subject.SubjectID, role.ID))
	admin.call("POST", "/api/web/records/Group", operator.CSRFToken, group, 201, nil)
	member.call("GET", manager, "", nil, 200, &view)
	member.call("POST", manager, subject.CSRFToken, change(view.Revision), 403, nil)
	member.call("GET", acl, "", nil, 403, nil)
	setAccess(none, none)
	member.call("GET", manager, "", nil, 403, nil)
	issue(member, 403, nil)

	// With delegated grants revoked, the same session now uses the
	// ordinaryMember role to exercise individual settings sections.
	runBrowserScenario(t, "role grants for integrations and schema sections", admin, member, func(t *testing.T, ctx context.Context, admin, member browserIAMClient) {
		const editor = "/api/web/admin/acl/roles/ordinaryMember"
		read := func() metadata.RoleInspection {
			t.Helper()
			var view metadata.RoleInspection
			admin.call("GET", editor, "", nil, 200, &view)
			return view
		}
		save := func(edit func(*metadata.RoleTemplate), status int) {
			t.Helper()
			view := read()
			if len(view.Definition.Settings) == 0 {
				t.Fatal("missing settings matrix")
			}
			edit(&view.Definition)
			body, err := json.Marshal(view.RoleView)
			if err != nil {
				t.Fatal(err)
			}
			admin.call("PUT", editor, operator.CSRFToken, body, status, nil)
		}
		editIntegrations := func(section metadata.SectionAccess) {
			t.Helper()
			save(func(role *metadata.RoleTemplate) { role.Settings["integrations"] = section }, 204)
		}
		section := metadata.SectionAccess{Read: true, Update: true, DenyRead: []string{"outgoing"}}
		editIntegrations(section)
		member.call("GET", keys, "", nil, 200, nil)
		var key iam.RecordKeyGrant
		issue(member, 201, &key)
		resource := keys + "/" + key.ID
		hooks := "/api/web/admin/webhooks?keyId=" + key.ID
		member.call("GET", hooks, "", nil, 403, nil)
		member.call("POST", resource+"/rotate", subject.CSRFToken, nil, 200, nil)
		section.Read, section.Update = false, false
		editIntegrations(section)
		if err := publish(ctx); err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(read().Definition.Settings["integrations"].DenyRead, []string{"outgoing"}) {
			t.Fatal("closing the section lost an explicit denial")
		}
		member.call("GET", keys, "", nil, 403, nil)
		issue(member, 403, nil)
		member.call("DELETE", resource, subject.CSRFToken, nil, 403, nil)
		section.Read, section.Update = true, true
		section.DenyUpdate = []string{"apiKeys"}
		editIntegrations(section)
		member.call("GET", keys, "", nil, 200, nil)
		member.call("GET", hooks, "", nil, 403, nil)
		issue(member, 403, nil)
		member.call("POST", resource+"/rotate", subject.CSRFToken, nil, 403, nil)
		member.call("DELETE", resource, subject.CSRFToken, nil, 403, nil)
		section.DenyRead, section.DenyUpdate = nil, []string{"outgoing"}
		editIntegrations(section)
		member.call("GET", hooks, "", nil, 200, nil)
		member.call("DELETE", "/api/web/admin/webhooks/"+records.NewID(), subject.CSRFToken, nil, 403, nil)
		member.call("DELETE", resource, subject.CSRFToken, nil, 204, nil)
		save(func(role *metadata.RoleTemplate) {
			role.Settings["access"] = metadata.SectionAccess{Read: true, Update: true}
		}, 400)
		save(func(role *metadata.RoleTemplate) {
			role.Settings["integrations"] = metadata.SectionAccess{Update: true}
		}, 400)
		save(func(role *metadata.RoleTemplate) {
			role.Settings["system"] = metadata.SectionAccess{Read: true, DenyRead: []string{"backups"}}
		}, 400)
		save(func(role *metadata.RoleTemplate) { role.Admin["apiKeys"]["read"] = false }, 400)
		// Backup file transfer is independent of creating or restoring a CRM backup.
		save(func(role *metadata.RoleTemplate) { role.Files["backups"]["create"] = true }, 204)
		if files := read().Definition.Files["backups"]; !files["create"] || files["read"] || files["delete"] {
			t.Fatal("upload expanded the transfer grants")
		}
		save(func(role *metadata.RoleTemplate) { role.Files["backups"]["create"] = false }, 204)
		save(func(role *metadata.RoleTemplate) { role.Files["backups"]["delete"] = true }, 400)
		const catalogs = manager + "/catalogs"
		const translations = manager + "/localization"
		schema := func(denied ...string) {
			t.Helper()
			save(func(role *metadata.RoleTemplate) {
				role.Settings["schema"] = metadata.SectionAccess{Read: true, Update: true, DenyRead: denied}
			}, 204)
		}
		schema("metadata", "localization")
		member.call("GET", manager, "", nil, 403, nil)
		member.call("GET", translations, "", nil, 403, nil)
		var lists metadata.ManagerView
		member.call("GET", catalogs, "", nil, 200, &lists)
		if len(lists.Objects) != 0 || len(lists.FieldTypes) != 0 || len(lists.OptionCatalogs) == 0 {
			t.Fatal("catalog-only grant exposed object definitions or lost the directory")
		}
		list := func(revision string) []byte {
			return []byte(fmt.Sprintf(`{"revision":%q,"id":"0e12881a-f3c5-4982-9bbc-a3502c2ae46b","key":"regions","name":"Region","options":[]}`, revision))
		}
		member.call("PUT", catalogs, subject.CSRFToken, list(lists.Revision), 200, nil)
		member.call("POST", manager, subject.CSRFToken, change(lists.Revision), 403, nil)
		schema("catalogs", "localization")
		var objects metadata.ManagerView
		member.call("GET", manager, "", nil, 200, &objects)
		if len(objects.OptionCatalogs) > 0 || len(objects.Objects) == 0 {
			t.Fatal("object-only grant exposed catalogs or lost object definitions")
		}
		member.call("GET", catalogs, "", nil, 403, nil)
		member.call("PUT", catalogs, subject.CSRFToken, list(objects.Revision), 403, nil)
		translated := []byte(fmt.Sprintf(`{"revision":%q,"objects":{"DelegatedNote":{"settings":{"translations":{"ru":{"label":"Документ"}}},"fields":{"label":{"type":"short_text"}}}}}`, objects.Revision))
		member.call("POST", manager, subject.CSRFToken, translated, 403, nil)
		member.call("POST", manager+"/preview", subject.CSRFToken, translated, 403, nil)
		switches := []byte(fmt.Sprintf(`{"revision":%q,"objects":{"DelegatedCalendar":{"settings":{"calendarEnabled":true}},"DelegatedTasks":{"settings":{"tasksEnabled":true}}}}`, objects.Revision))
		member.call("POST", manager+"/preview", subject.CSRFToken, switches, 200, nil)
		var saved struct{ Revision string }
		member.call("POST", manager, subject.CSRFToken, switches, 200, &saved)
		for _, key := range []string{"DelegatedCalendar", "DelegatedTasks"} {
			var schema records.RecordSchema
			member.call("GET", "/api/web/records/"+key+"/schema", "", nil, 200, &schema)
			if len(schema.Schedule) != 5 {
				t.Fatalf("missing published schedule on %s", key)
			}
		}
		manual := []byte(fmt.Sprintf(`{"revision":%q,"objects":{"DelegatedCalendar":{"settings":{"calendarEnabled":true,"translations":{"ru":{"fields":{"scheduleStart":"Другое начало"}}}}}}}`, saved.Revision))
		member.call("POST", manager, subject.CSRFToken, manual, 403, nil)
		schema("metadata", "catalogs")
		member.call("GET", manager, "", nil, 403, nil)
		var captions metadata.ManagerView
		member.call("GET", translations, "", nil, 200, &captions)
		if len(captions.OptionCatalogs) > 0 || len(captions.FieldTypes) > 0 || len(captions.Objects) == 0 {
			t.Fatal("translation projection crossed section boundaries")
		}
		localize := []byte(fmt.Sprintf(`{"revision":%q,"object":"DelegatedNote","translations":{"ru":{"label":"Документ"}}}`, captions.Revision))
		member.call("PUT", translations, subject.CSRFToken, localize, 200, nil)
		member.call("PUT", translations, subject.CSRFToken, localize, 409, nil)
		member.call("GET", translations, "", nil, 200, &captions)
		if !slices.ContainsFunc(captions.Objects, func(obj metadata.ManagerObjectView) bool {
			return obj.Key == "DelegatedNote" && slices.ContainsFunc(obj.Properties, func(property metadata.ManagerProperty) bool {
				return property.Path == "/settings/translations" && string(property.Value) == `{"ru":{"label":"Документ"}}`
			})
		}) {
			t.Fatal("delegated translation did not persist")
		}
		member.call("PUT", editor, subject.CSRFToken, []byte(`{}`), 403, nil)
		member.call("GET", "/api/web/admin/configuration/history", "", nil, 403, nil)
		member.call("POST", unblock, subject.CSRFToken, []byte(`{"ip":"192.0.2.77"}`), 403, nil)
	})
}
