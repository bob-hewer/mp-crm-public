package metadata

import (
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/resources"
)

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
