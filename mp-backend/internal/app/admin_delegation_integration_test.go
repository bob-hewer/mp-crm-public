package app

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func testDelegatedSettings(t *testing.T, admin, member browserIAMClient, publish func(context.Context) error, root string) {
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
	adminDir := filepath.Join(root, "acl", "admin")
	if err := os.MkdirAll(adminDir, 0700); err != nil {
		t.Fatal(err)
	}
	writePolicy := func(name, grants string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(adminDir, name+".json"), []byte(`{"general":{`+grants+`}}`), 0600); err != nil {
			t.Fatal(err)
		}
	}
	apply := func() {
		t.Helper()
		if err := publish(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	grant := func(action string) string { return fmt.Sprintf(`"%s":{}`, action) }
	const keyRequest = `{"name":"Delegated browser key","scopes":["records:read"]}`
	issue := func(status int, response any) {
		t.Helper()
		member.call("POST", keys, subject.CSRFToken, []byte(keyRequest), status, response)
	}

	// Start with an unrelated direct role. Publishing a General grant must
	// become effective only when this very session's user is also assigned General.
	admin.call("POST", roles, operator.CSRFToken, []byte(fmt.Sprintf(`{"values":{"name":"Ordinary member","key":"ordinaryMember","users":[{"id":%q}]}}`, subject.SubjectID)), 201, nil)
	const general = roles + "/" + metadata.GeneralRoleID
	var role records.Row
	admin.call("GET", general, "", nil, 200, &role)
	link := general + "/relations/users/User/" + subject.SubjectID
	var assigned records.Row
	admin.call("PUT", fmt.Sprintf("%s?version=%d", link, role.Version), operator.CSRFToken, nil, 200, &assigned)
	member.call("GET", manager, "", nil, 403, nil)
	issue(403, nil)
	writePolicy("metadata", grant("read"))
	apply()
	var view metadata.ManagerView
	member.call("GET", manager, "", nil, 200, &view)
	member.call("POST", manager, subject.CSRFToken, change(view.Revision), 403, nil)
	issue(403, nil)

	writePolicy("metadata", grant("read")+","+grant("update"))
	writePolicy("apiKeys", grant("read"))
	apply()
	member.call("GET", keys, "", nil, 200, nil)
	member.call("GET", "/api/web/admin/environment", "", nil, 403, nil)
	member.call("PUT", "/api/web/admin/environment", subject.CSRFToken, []byte(`{}`), 403, nil)
	issue(403, nil)
	writePolicy("apiKeys", grant("create")+","+grant("update"))
	apply()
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
	issue(201, &key)
	if !records.ValidID(key.ID) || !records.ValidID(key.UserID) || key.UserID == subject.SubjectID || key.Token == "" {
		t.Fatal("expected a separate API user")
	}
	member.call("DELETE", keys+"/"+key.ID, subject.CSRFToken, nil, 204, nil)

	member.call("GET", acl, "", nil, 403, nil)
	member.call("PUT", acl, subject.CSRFToken, []byte(`{"grants":[]}`), 403, nil)
	member.call("POST", unblock, subject.CSRFToken, []byte(`{"ip":"192.0.2.77"}`), 403, nil)
	member.call("DELETE", fmt.Sprintf("%s?version=%d", link, assigned.Version), subject.CSRFToken, nil, 403, nil)

	writePolicy("metadata", grant("read"))
	apply()
	member.call("GET", manager, "", nil, 200, &view)
	member.call("POST", manager, subject.CSRFToken, change(view.Revision), 403, nil)
	// The other direct role cannot retain either resource grant after removal
	// of General. The browser continues to use the original session.
	admin.call("DELETE", fmt.Sprintf("%s?version=%d", link, assigned.Version), operator.CSRFToken, nil, 204, nil)
	member.call("GET", manager, "", nil, 403, nil)
	issue(403, nil)

	// Membership through a group uses the same policy and does not make the user an administrator.
	group := []byte(fmt.Sprintf(`{"values":{"name":"Settings readers","users":[{"id":%q}],"roles":[{"id":%q}]}}`, subject.SubjectID, metadata.GeneralRoleID))
	admin.call("POST", "/api/web/records/Group", operator.CSRFToken, group, 201, nil)
	member.call("GET", manager, "", nil, 200, &view)
	member.call("POST", manager, subject.CSRFToken, change(view.Revision), 403, nil)
	member.call("GET", acl, "", nil, 403, nil)
	for _, name := range []string{"metadata", "apiKeys"} {
		if err := os.Remove(filepath.Join(adminDir, name+".json")); err != nil {
			t.Fatal(err)
		}
	}
	apply()
	member.call("GET", manager, "", nil, 403, nil)
	issue(403, nil)

}
