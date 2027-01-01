package metadata

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"mpcrm/resources"
)

func TestManagerObjectDeletion(t *testing.T) {
	const key = "definition/objects/Payment.json"
	const removed = `{"settings":{"deleted":true},"fields":{"amount":{"type":"integer"}}}`
	factory := resources.Factory()
	files := sourceFiles(map[string]string{key: `{"fields":{"amount":{"type":"integer"}}}`})
	active, err := Load(factory, files)
	if err != nil {
		t.Fatal(err)
	}
	if active.ObjectSetting("User", "/settings/deleted").Visible || !active.ObjectSetting("Payment", "/settings/deleted").Editable {
		t.Fatal("only installation objects support deletion")
	}
	if _, changed := active.Definitions().Protection["objects/Payment"].Settings["/settings/deleted"]; changed {
		t.Fatal("synthetic protection would change existing publication digests")
	}
	view := active.ManagerView()
	view.RestrictAdminSettings()
	for _, obj := range view.Objects {
		for _, prop := range obj.Properties {
			if prop.Path == "/settings/deleted" && prop.Editable {
				t.Fatal("delegated editor can delete objects")
			}
		}
	}
	for _, object := range []string{"User", "Task", "NewObject"} {
		if _, err := active.ManagerOverrides(factory, files, map[string]json.RawMessage{object: json.RawMessage(`{"settings":{"deleted":true}}`)}); !errors.Is(err, ErrChangeForbidden) {
			t.Errorf("deleting %s: %v", object, err)
		}
	}
	override, err := active.ManagerOverrides(factory, files, map[string]json.RawMessage{"Payment": json.RawMessage(removed)})
	if err != nil {
		t.Fatal(err)
	}
	next, err := LoadChanges(factory, files, override, nil)
	if err != nil {
		t.Fatal(err)
	}
	if next.HasSameAdminSettings(active) || next.HasRecordObject("Payment") || next.ObjectUse("Payment").Visible || next.ObjectAccess("Payment").Open ||
		slices.Contains(next.RelationTargetCandidates(), "Payment") || next.CanPurge(PurgeTarget{Object: "Payment"}) {
		t.Fatal("deleted object accessible, purgeable or deletion not restricted")
	}
	if obj := next.Definitions().Objects["Payment"]; !obj.Deleted() || obj.Fields["amount"].Type != "integer" {
		t.Fatal("lost the original declaration")
	}
	if !slices.ContainsFunc(next.ManagerView().Objects, func(obj ManagerObjectView) bool {
		return obj.Key == "Payment" && !obj.Open && !obj.AddFields && !obj.AddRelations && len(obj.Fields) == 0 &&
			len(obj.Properties) == 1 && obj.Properties[0].Path == "/settings/deleted" && !obj.Properties[0].Editable &&
			string(obj.Properties[0].Value) == "true"
	}) {
		t.Fatal("expected only a reserved key and read-only deletion status")
	}
	for _, replacement := range []string{`{}`, `{"settings":{"deleted":false}}`, removed} {
		_, err := next.ManagerOverrides(factory, files, map[string]json.RawMessage{"Payment": json.RawMessage(replacement)})
		if issue, ok := ObjectChangeIssue(err); !ok || issue.Object != "Payment" || issue.Code != "reserved_name" {
			t.Errorf("reused a deleted key: %v", err)
		}
	}
}

func TestObjectDeletionDependencies(t *testing.T) {
	const payment = "definition/objects/Payment.json"
	for _, files := range []map[string]string{
		{payment: `{"settings":{"deleted":true,"archived":true}}`},
		{payment: `{"settings":{"deleted":true},"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`},
		{payment: `{"settings":{"deleted":true}}`, "definition/objects/Invoice.json": `{"fields":{"link":{"type":"relation"}},"relations":{"link":{"targets":["Payment"]}}}`},
	} {
		_, err := Load(resources.Factory(), sourceFiles(files))
		if issue, ok := ObjectChangeIssue(err); !ok || issue.Object != "Payment" || issue.Path != "/settings/deleted" {
			t.Errorf("expected a deletion conflict: %v", err)
		}
	}
}

func TestManagerObjectOriginIncludesArchivedDefinitions(t *testing.T) {
	catalog, err := Load(resources.Factory(), sourceFiles(map[string]string{
		"definition/objects/Payment.json": `{"settings":{"archived":true}}`,
		"definition/objects/Invoice.json": `{}`,
	}))
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]bool{}
	for _, object := range catalog.ManagerView().Objects {
		found[object.Key] = object.Instance
	}
	if instance, ok := found["User"]; !ok || instance || !found["Payment"] || !found["Invoice"] {
		t.Fatalf("unexpected object origins: %v", found)
	}
}

func TestManagerListsSystemFieldsWithoutOpeningThem(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Contact.json": `{}`}))
	if err != nil {
		t.Fatal(err)
	}
	defs := c.Definitions()
	for _, obj := range c.ManagerView().Objects {
		listed := map[string]ManagerFieldView{}
		for _, f := range obj.Fields {
			listed[f.Key] = f
		}
		for key, field := range defs.Objects[obj.Key].Fields {
			entry, found := listed[key]
			if field.IsCredential() {
				if found || c.FieldUse(obj.Key, key).Visible {
					t.Errorf("credential exposed: %s.%s", obj.Key, key)
				}
				continue
			}
			if !found || !c.FieldUse(obj.Key, key).Visible {
				t.Errorf("missing from manager or record use: %s.%s", obj.Key, key)
			}
			if (!obj.Instance || isAuditField(key) || key == c.TagField(obj.Key)) && (entry.Open || len(entry.Properties) != 0) {
				t.Errorf("opened system settings: %s.%s", obj.Key, key)
			}
		}
	}
}

func TestGeneratedFieldProtection(t *testing.T) {
	factory := factorySnapshot(t)
	factory["protection/objects/User.json"].Data = []byte(`{
		"visible":true,"objectUse":{"visible":true,"relatable":true},
		"fields":{"tags":{"visible":false},"createdAt":{"visible":true,"use":{"visible":false}}}
	}`)
	c, err := Load(factory, nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.FieldAccess("User", "tags").Visible || !c.FieldUse("User", "tags").Visible ||
		!c.FieldAccess("User", "createdAt").Visible || c.FieldUse("User", "createdAt").Visible {
		t.Fatal("generated fields ignored independent manager and record visibility")
	}
	if !c.FieldAccess("Task", "tags").Visible || !c.FieldUse("Task", "createdAt").Visible {
		t.Fatal("User protection affected a different object")
	}
	d := c.Definitions()
	d.Protection["objects/User"].Fields["tags"] = ManagerProtection{Visible: true, Open: true}
	if _, err := Compile(d); err == nil {
		t.Fatal("opened generated tag settings")
	}
}

func TestManagerViewRespectsClosedNodesAndHiddenDescendants(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Payment.json": `{"fields":{"stage":{"type":"enum","settings":{"label":"Public label","rules":{"validation":{"invalidWhen":[{"field":"stage","op":"is_null"}],"message":"PRIVATE-REASON"}}}},"amount":{"type":"currency"},"secretName":{"type":"short_text"}}}`}))
	if err != nil {
		t.Fatal(err)
	}
	d := c.Definitions()
	p := d.Protection["objects/Payment"]
	p.Fields["stage"].Settings["/settings/rules/validation/message"] = SettingAccess{Editable: true}
	p.Fields["secretName"].Settings["/key"] = SettingAccess{}
	d.Protection["objects/Payment"] = p
	c, err = Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	v := c.ManagerView()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"PRIVATE-REASON", "secretName", "passwordHash"} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("manager leaked %q", secret)
		}
	}
	if v.Revision != c.Digest() {
		t.Fatal("unbound view")
	}
	var foundUser, foundPayment, publicLabel, unconfigured, closedAttr bool
	for _, o := range v.Objects {
		switch o.Key {
		case "User":
			if o.Open || o.AddFields || o.AddRelations || len(o.Properties) != 0 {
				t.Fatal("closed object details", o)
			}
			for _, f := range o.Fields {
				if f.Key == "login" {
					foundUser = true
					if f.Open || len(f.Properties) != 0 {
						t.Fatal("closed field settings", f)
					}
				}
			}
		case "Payment":
			foundPayment = o.Open
			for _, f := range o.Fields {
				if f.Key == "stage" {
					for _, p := range f.Properties {
						if p.Path == "/settings/label" {
							publicLabel = string(p.Value) == `"Public label"` && p.Editable
						}
						if p.Path == "/settings/description" {
							unconfigured = p.Kind == "text" && p.Value == nil
						}
						if p.Path == "/settings/rules/validation/message" {
							t.Fatal("disclosed hidden property", p)
						}
					}
				}
				if f.Key == "amount" {
					for _, a := range f.Attributes {
						if a.Key == "amountCurrency" {
							closedAttr = !a.Open && a.Role == "currency"
						}
					}
				}
			}
		}
	}
	if !foundUser || !foundPayment || !publicLabel || !unconfigured || !closedAttr {
		t.Fatalf("missing allowed metadata: %v %v %v %v %v", foundUser, foundPayment, publicLabel, unconfigured, closedAttr)
	}
}

func TestManagerViewIsCallerOwnedAndDeterministic(t *testing.T) {
	c, err := Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	v := c.ManagerView()
	before, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	for _, ft := range v.FieldTypes {
		if ft.Composition != nil && len(ft.Composition.Attributes) > 0 {
			ft.Composition.Attributes[0].Role = "changed"
		}
	}
	if len(v.RelationTargets) == 0 {
		t.Fatal("missing manual relation targets")
	}
	v.RelationTargets[0] = "changed"
	after, err := json.Marshal(c.ManagerView())
	if err != nil || string(before) != string(after) {
		t.Fatalf("changed manager view: %v", err)
	}
}

func TestManagerLookupThroughClosedTarget(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{
		"definition/objects/Artist.json": `{
			"fields": {
				"assignee": {"type":"relation"},
				"responsibleName": {"type":"lookup","settings":{"calculation":{"path":"assignee.name"}}}
			},
			"relations": {"assignee":{"targets":["User"]}}
		}`,
	}))
	if err != nil {
		t.Fatal(err)
	}
	for _, object := range c.ManagerView().Objects {
		if object.Key != "User" {
			continue
		}
		kinds := map[string]string{}
		for _, field := range object.Fields {
			if field.Open || len(field.Properties) != 0 {
				t.Fatal("exposed closed user settings", field)
			}
			if field.CalculationKind == "" {
				continue
			}
			path, err := c.CalculationPath("Artist", "assignee."+field.Key)
			if err != nil || path.Kind != field.CalculationKind {
				t.Fatalf("invalid lookup candidate %s: %v", field.Key, err)
			}
			kinds[field.Key] = field.CalculationKind
		}
		if kinds["name"] != "text" || kinds["login"] != "text" || kinds["userType"] != "" {
			t.Fatalf("unexpected user calculation fields %v", kinds)
		}
		return
	}
	t.Fatal("missing user object")
}

func TestManagerScopeTargetsFollowPublishedEligibility(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{
		"definition/objects/Proposal.json": `{"fields":{"assignee":{"type":"relation"},"editors":{"type":"relation_many"},"teams":{"type":"relation_many"}},"relations":{"assignee":{"targets":["User"]},"editors":{"targets":["User"]},"teams":{"targets":["Group"]}}}`,
	}))
	if err != nil {
		t.Fatal(err)
	}
	for _, object := range c.ManagerView().Objects {
		if object.Key != "Proposal" {
			continue
		}
		actual := map[string]string{}
		for _, field := range object.Fields {
			if field.ScopeTarget != "" {
				actual[field.Key] = field.ScopeTarget
			}
		}
		if len(actual) != 2 || actual["assignee"] != "User" || actual["teams"] != "Group" {
			t.Fatalf("unexpected scope candidates %v", actual)
		}
		return
	}
	t.Fatal("object missing from manager")
}

func TestRecordPolicyControlsSystemRoles(t *testing.T) {
	factory := aclFactoryFiles(t)
	load := func() *Catalog {
		c, err := Load(factory, nil)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	c := load()
	if !slices.Equal(c.ProtectedRoleIDs(), []string{GeneralRoleID}) || c.RecordFieldEditable("Role", GeneralRoleID, "name") || !c.RecordFieldEditable("Role", GeneralRoleID, "users") {
		t.Fatal("system role must be protected except for memberships")
	}
	p := factory["protection/objects/Role.json"]
	var doc map[string]any
	if err := json.Unmarshal(p.Data, &doc); err != nil {
		t.Fatal(err)
	}
	doc["records"] = map[string]any{GeneralRoleID: map[string]any{"editableFields": []string{"name"}}}
	p.Data, _ = json.Marshal(doc)
	c = load()
	if len(c.ProtectedRoleIDs()) != 0 || !c.RecordFieldEditable("Role", GeneralRoleID, "name") || c.RecordFieldEditable("Role", GeneralRoleID, "users") {
		t.Fatal("new release must determine permissions and writable properties independently")
	}
}
