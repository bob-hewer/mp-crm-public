package postgres

import (
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

func TestRecordImageSchema(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Contact.json": {Data: []byte(`{"fields":{"portrait":{"type":"image","settings":{"mode":"avatar"}}}}`)},
		"definition/objects/Project.json": {Data: []byte(`{"fields":{"portrait":{"type":"image","settings":{"mode":"cover"}}}}`)},
		"definition/objects/Asset.json":   {Data: []byte(`{"fields":{"portrait":{"type":"image","settings":{"mode":"none"}}}}`)},
		"definition/objects/Legacy.json":  {Data: []byte(`{"fields":{"portrait":{"type":"image"}}}`)},
	})
	for object, want := range map[string]string{"Contact": `"avatar"`, "Project": `"cover"`, "Asset": `"none"`, "Legacy": ""} {
		view, err := repo.RecordSchema(ctx, admin, object)
		if err != nil {
			t.Fatal(err)
		}
		f := view.Fields["portrait"]
		if f.Type != "image" || string(f.Settings["mode"]) != want {
			t.Errorf("%s image settings: %+v, want mode %q", object, f, want)
		}
	}
	actor, role := costActor(t, repo, admin)
	acl := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role, Action: "read", Scope: "all", Fields: []string{"name"}}}}
	if err := repo.publishACL(ctx, admin, "Contact", acl); err != nil {
		t.Fatal(err)
	}
	view, err := repo.RecordSchema(ctx, actor, "Contact")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := view.Fields["portrait"]; ok {
		t.Error("unreadable image in record schema")
	}
}
