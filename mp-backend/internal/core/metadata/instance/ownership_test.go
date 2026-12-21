package instance

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/resources"
)

func TestManagerOwnershipSwitches(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	ctx := t.Context()
	f.db.PublishObjectDefinitions = func(_ context.Context, next *metadata.Catalog, _ string, _ access.Principal, _ ...metadata.RetypeConfirmation) error {
		if !next.HasSameACLOverrides(f.service.Snapshot()) || next.HasSameAdminSettings(f.service.Snapshot()) {
			t.Fatal("ownership must require an administrator without changing grants")
		}
		f.accepted = next.Digest()
		return nil
	}
	for _, object := range []string{"Incoming", "Lead"} {
		docs := map[string]json.RawMessage{object: json.RawMessage(`{"settings":{"assigneeEnabled":true,"groupEnabled":true}}`)}
		preview, err := f.service.PreviewObjects(ctx, f.accepted, docs)
		if err != nil {
			t.Fatal(err)
		}
		revision, err := f.service.SubmitAs(ctx, access.Principal{}, f.accepted, docs)
		if err != nil || revision != preview.Digest() {
			t.Fatal("publication differs from preview", revision, err)
		}
		c := f.service.Snapshot()
		for key, target := range map[string]string{"assignee": "User", "group": "Group"} {
			if !c.ValidScopeField(object, key, target) {
				t.Fatal("missing ownership field", key)
			}
		}
		p, _ := c.RecordACL(object, nil)
		if p.AssigneeField() != "assignee" || p.GroupField != "group" || !slices.Contains(c.AvailableScopes(object), "group") {
			t.Fatal("incorrect record scopes", p)
		}
	}
}

func TestManagerReservesOwnershipKeys(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	ctx := t.Context()
	f.db.Apply = func(_ context.Context, next *metadata.Catalog, _ bool, _ string) error {
		f.accepted = next.Digest()
		return nil
	}
	for _, key := range []string{"assignee", "assigneeId", "assigneeName", "group", "groupIds", "groupNames", "groupId", "groupName"} {
		manual := map[string]json.RawMessage{"Lead": json.RawMessage(`{"fields":{"` + key + `":{"type":"short_text"}}}`)}
		_, err := f.service.PreviewObjects(ctx, f.accepted, manual)
		if issue, ok := metadata.ObjectChangeIssue(err); !ok || issue.Code != "reserved_name" || issue.Field != key {
			t.Errorf("manual %s lacks a field-key problem: %+v (%v)", key, issue, err)
		}
	}
	manualRelation := map[string]json.RawMessage{"Lead": json.RawMessage(`{"settings":{"groupEnabled":true},"relations":{"group":{"targets":["User"]}}}`)}
	_, err := f.service.PreviewObjects(ctx, f.accepted, manualRelation)
	if issue, ok := metadata.ObjectChangeIssue(err); !ok || issue.Code != "reserved_name" || issue.Field != "group" {
		t.Fatal("replaced manual binding", err)
	}
	// A pre-existing user relation, even with the expected type and target,
	// cannot grant access simply because its key matches.
	legacy := map[string]json.RawMessage{"Lead": json.RawMessage(`{"fields":{"assignee":{"type":"relation"},"groupIds":{"type":"short_text"}},"relations":{"assignee":{"targets":["User"]}}}`)}
	if _, err := f.service.Submit(ctx, f.accepted, legacy); err != nil {
		t.Fatal(err)
	}
	for _, setting := range []string{"assigneeEnabled", "groupEnabled"} {
		// Even omitting the old field in a replacement must not claim it.
		_, err := f.service.PreviewObjects(ctx, f.accepted, map[string]json.RawMessage{"Lead": json.RawMessage(`{"settings":{"` + setting + `":true}}`)})
		if issue, ok := metadata.ObjectChangeIssue(err); !ok || issue.Code != "reserved_name" {
			t.Errorf("%s claimed an unrelated key: %+v (%v)", setting, issue, err)
		}
	}
}

func TestManagerRestoresEmptyOwnershipFields(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	ctx := t.Context()
	f.db.PublishObjectDefinitions = func(_ context.Context, next *metadata.Catalog, _ string, _ access.Principal, _ ...metadata.RetypeConfirmation) error {
		if !next.HasSameACLOverrides(f.service.Snapshot()) {
			t.Fatal("unexpected role change")
		}
		f.accepted = next.Digest()
		return nil
	}
	save := func(enabled bool) *metadata.Catalog {
		t.Helper()
		view, err := f.service.View(ctx)
		if err != nil {
			t.Fatal(err)
		}
		doc := map[string]any{"settings": map[string]bool{"assigneeEnabled": enabled, "groupEnabled": enabled}}
		// A second autosave may precede the first refresh that returns the
		// server-generated field definitions.
		raw, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.service.SubmitAs(ctx, access.Principal{}, view.Revision, map[string]json.RawMessage{"Lead": raw}); err != nil {
			t.Fatal(err)
		}
		return f.service.Snapshot()
	}
	original := save(true)
	off := save(false)
	fields, _ := off.RecordFields("Lead")
	p, _ := off.RecordACL("Lead", nil)
	if slices.Contains(fields, "assignee") || slices.Contains(fields, "group") || slices.Contains(off.AvailableScopes("Lead"), "group") || p.AssigneeField() != "" || p.GroupField != "" {
		t.Fatal("disabled fields still active", fields, p)
	}
	on := save(true)
	restored, _ := on.RecordACL("Lead", nil)
	if on.Translations("Lead")["ru"].Fields["assignee"] != "Ответственный" {
		t.Fatal("lost automatic field translation")
	}
	if restored.AssigneeField() != "assignee" || restored.GroupField != "group" || !on.ValidScopeField("Lead", "assignee", "User") || !on.ValidScopeField("Lead", "group", "Group") || original.Definitions().ACLDigest != on.Definitions().ACLDigest || on.Definitions().ACLDigest == off.Definitions().ACLDigest {
		t.Fatal("failed to restore original ownership", restored)
	}
}

func TestManagerCannotRedirectOwnershipThroughACL(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	ctx := t.Context()
	f.db.PublishObjectDefinitions = func(_ context.Context, next *metadata.Catalog, _ string, _ access.Principal, _ ...metadata.RetypeConfirmation) error {
		f.accepted = next.Digest()
		return nil
	}
	f.db.PublishObjectACL = func(_ context.Context, next *metadata.Catalog, _ string, _ access.Principal, _ string) error {
		f.accepted = next.Digest()
		return nil
	}
	docs := map[string]json.RawMessage{"Lead": json.RawMessage(`{"fields":{"editors":{"type":"relation_many"},"reviewer":{"type":"relation"}},"relations":{"editors":{"targets":["Group"]},"reviewer":{"targets":["User"]}}}`)}
	if _, err := f.service.SubmitAs(ctx, access.Principal{}, f.accepted, docs); err != nil {
		t.Fatal(err)
	}
	for _, p := range []metadata.ObjectACL{
		{Grants: []metadata.RoleGrant{{RoleID: metadata.GeneralRoleID, Action: "read", Scope: "group"}}},
		{Grants: []metadata.RoleGrant{}, GroupField: "editors"},
		{Grants: []metadata.RoleGrant{}, OwnerField: "reviewer"},
	} {
		if err := f.service.SubmitACL(ctx, access.Principal{}, "Lead", f.accepted, p); err == nil {
			t.Error("unrelated relation granted ownership", p)
		}
	}
}

func TestManagerRetainsLegacyOwnershipBindings(t *testing.T) {
	dir, state, _, _ := saveFixture(t)
	const lead = `{"fields":{"reviewer":{"type":"relation","settings":{"label":"Reviewer"}},"teams":{"type":"relation_many"},"other":{"type":"relation"}},"relations":{"reviewer":{"targets":["User"]},"teams":{"targets":["Group"]},"other":{"targets":["Group"]}}}`
	files := map[string]string{
		"definition/objects/Lead.json": lead,
		metadata.ObjectACLPath("Lead"): `{"$ownerField":"reviewer","$groupField":"teams","general":{"read":{"group":{"attributeAccess":{"name":"group"}}}}}`,
	}
	for name, data := range files {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	var digest string
	db := publication.Acceptance{
		Apply:   func(_ context.Context, c *metadata.Catalog, _ bool, _ string) error { digest = c.Digest(); return nil },
		Current: func(context.Context) (string, error) { return digest, nil },
		PublishObjectDefinitions: func(_ context.Context, c *metadata.Catalog, _ string, _ access.Principal, _ ...metadata.RetypeConfirmation) error {
			digest = c.Digest()
			return nil
		},
		FieldHasValues: func(context.Context, *metadata.Catalog, string, string) (bool, error) { return true, nil },
	}
	service := publication.New(resources.Factory(), NewFiles(dir, state), db, nil)
	ctx := t.Context()
	if err := service.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	original, _ := service.Snapshot().ObjectACL("Lead")
	for _, on := range []bool{false, true} {
		doc := map[string]any{}
		if err := json.Unmarshal([]byte(lead), &doc); err != nil {
			t.Fatal(err)
		}
		doc["settings"] = map[string]bool{"assigneeEnabled": on, "groupEnabled": on}
		body, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := service.SubmitAs(ctx, access.Principal{}, digest, map[string]json.RawMessage{"Lead": body}); err != nil {
			t.Fatal(err)
		}
		c := service.Snapshot()
		stored, _ := c.ObjectACL("Lead")
		p, _ := c.RecordACL("Lead", nil)
		if !reflect.DeepEqual(original.Grants, stored.Grants) || stored.OwnerField != "reviewer" || stored.GroupField != "teams" ||
			on && (p.AssigneeField() != "reviewer" || p.GroupField != "teams") || !on && (p.AssigneeField() != "" || p.GroupField != "") {
			t.Fatal("changed legacy bindings or exceptions", stored, p)
		}
		for _, key := range []string{"assignee", "group"} {
			if _, _, exists := c.RecordField("Lead", key); exists {
				t.Fatal("duplicate relation", key)
			}
		}
		if c.FieldSetting("Lead", "reviewer", "/settings/archived").Editable || c.FieldSetting("Lead", "teams", "/settings/hidden").Editable {
			t.Fatal("manager offered a conflicting manual lifecycle change")
		}
	}
}
