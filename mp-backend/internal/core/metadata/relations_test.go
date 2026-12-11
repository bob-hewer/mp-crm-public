package metadata

import (
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/resources"
)

// A relation never chooses a storage owner from iteration order, even when both
// endpoints have the same object and cardinality.
func TestSelfRelationBinding(t *testing.T) {
	src := fstest.MapFS{"definition/objects/Contact.json": {Data: []byte(`{"fields":{"follows":{"type":"relation_many"},"followers":{"type":"relation_many"}},"relations":{"follows":{"targets":["Contact"]},"followers":{"targets":["Contact"],"inverseOf":"follows"}}}`)}}
	c, err := Load(resources.Factory(), src)
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		field, opposite string
		reversed        bool
	}{{"follows", "followers", false}, {"followers", "follows", true}} {
		b, ok := c.RelationBinding("Contact", test.field)
		want := RelationBinding{OwnerObject: "Contact", OwnerField: "follows", OwnerCardinality: "many", TargetObject: "Contact", InverseField: test.opposite, Reversed: test.reversed}
		if !ok || b != want {
			t.Fatalf("%s = %+v want %+v", test.field, b, want)
		}
	}
	if _, ok := c.RelationBinding("Contact", "name"); ok {
		t.Fatal("scalar returned a relation binding")
	}
}
func TestImplicitFactoryNameIsAnExistingProtectedField(t *testing.T) {
	factory := relationAuthoringFactory(t)
	// Case allows adding fields but has no grant to alter its name field.
	unchanged, err := Load(factory, sourceFiles(map[string]string{"definition/objects/Case.json": `{"fields":{"name":{"type":"integer"}}}`}))
	if err != nil || unchanged.Definitions().Objects["Case"].Fields["name"].Type != "short_text" {
		t.Fatalf("factory name treated as a newly added field: %v", err)
	}
	factory["protection/objects/Case.json"] = &fstest.MapFile{Data: []byte(`{"visible":true,"open":true,"objectUse":{"relatable":true},"fields":{"name":{"visible":true,"open":true,"settings":{"/settings/required":{"visible":true,"editable":true}}}}}`)}
	c, err := Load(factory, sourceFiles(map[string]string{"definition/objects/Case.json": `{"fields":{"name":{"settings":{"required":false}}}}`}))
	if err != nil {
		t.Fatal(err)
	}
	if got := c.Definitions().Objects["Case"].Fields["name"]; got.Type != "short_text" || string(got.Settings["required"]) != "false" {
		t.Fatal(got)
	}
}

func TestChangingInverseRequiresPermissionForThatTarget(t *testing.T) {
	factory := relationAuthoringFactory(t)
	factory["definition/objects/Task.json"] = &fstest.MapFile{Data: []byte(`{"fields":{"case":{"type":"relation"}},"relations":{"case":{"targets":["Case"]}}}`)}
	factory["definition/objects/Case.json"] = &fstest.MapFile{Data: []byte(`{"fields":{"tasks":{"type":"relation_many"}},"relations":{"tasks":{"targets":["Task"]}}}`)}
	factory["protection/objects/Case.json"] = &fstest.MapFile{Data: []byte(`{"visible":true,"open":true,"objectUse":{"relatable":true},"fields":{"tasks":{"visible":true,"open":true,"settings":{"/relation":{"visible":true,"editable":true}}}}}`)}
	_, err := Load(factory, sourceFiles(map[string]string{"definition/objects/Case.json": `{"relations":{"tasks":{"inverseOf":"case"}}}`}))
	if !errors.Is(err, ErrChangeForbidden) {
		t.Fatalf("new manual binding to protected target accepted: %v", err)
	}
}
func TestInvalidInverseEndpoints(t *testing.T) {
	for _, tc := range []struct{ why, fieldType, counterType, inverse, counterTargets, counterSettings string }{
		{"no such field", "relation_many", "relation", "absent", `["Case"]`, ""},
		{"two to-one", "relation", "relation", "owner", `["Case"]`, ""},
		{"target does not point back", "relation_many", "relation", "owner", `["User"]`, ""},
		{"inverse chain", "relation_many", "relation_many", "owner", `["Case"]`, `,"inverseOf":"children"`},
		{"polymorphic owner", "relation_many", "parent", "owner", `["Case"]`, ""},
		{"polymorphic inverse", "parent_many", "relation", "owner", `["Case"]`, ""},
	} {
		t.Run(tc.why, func(t *testing.T) {
			_, err := Load(resources.Factory(), sourceFiles(map[string]string{
				"definition/objects/Case.json": `{"fields":{"children":{"type":"` + tc.fieldType + `"}},"relations":{"children":{"targets":["Item"],"inverseOf":"` + tc.inverse + `"}}}`,
				"definition/objects/Item.json": `{"fields":{"owner":{"type":"` + tc.counterType + `"}},"relations":{"owner":{"targets":` + tc.counterTargets + tc.counterSettings + `}}}`,
			}))
			if err == nil {
				t.Fatal("invalid endpoint pair accepted")
			}
		})
	}
	_, err := Load(resources.Factory(), sourceFiles(map[string]string{
		"definition/objects/Case.json": `{"fields":{"items":{"type":"relation_many"},"duplicates":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"],"inverseOf":"owner"},"duplicates":{"targets":["Item"],"inverseOf":"owner"}}}`,
		"definition/objects/Item.json": `{"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["Case"]}}}`,
	}))
	if err == nil {
		t.Fatal("second inverse for one endpoint accepted")
	}
}
