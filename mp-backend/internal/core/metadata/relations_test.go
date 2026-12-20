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
		object, field, owner, opposite string
		reversed                       bool
	}{
		{"Contact", "follows", "follows", "followers", false},
		{"Contact", "followers", "follows", "follows", true},
		{"Task", "predecessors", "predecessors", "successors", false},
		{"Task", "successors", "predecessors", "predecessors", true},
		{"Task", "relatedTasks", "relatedTasks", "", false},
	} {
		b, ok := c.RelationBinding(test.object, test.field)
		want := RelationBinding{OwnerObject: test.object, OwnerField: test.owner, OwnerCardinality: "many", TargetObject: test.object, InverseField: test.opposite, Reversed: test.reversed}
		if !ok || b != want {
			t.Fatalf("%s = %+v want %+v", test.field, b, want)
		}
		if test.object == "Task" && (c.FieldAccess("Task", test.field).Open || !c.FieldUse("Task", test.field).Visible) {
			t.Fatalf("task relation %s must be visible and protected", test.field)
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
	factory["definition/objects/SampleTask.json"] = &fstest.MapFile{Data: []byte(`{"fields":{"case":{"type":"relation"}},"relations":{"case":{"targets":["Case"]}}}`)}
	factory["definition/objects/Case.json"] = &fstest.MapFile{Data: []byte(`{"fields":{"tasks":{"type":"relation_many"}},"relations":{"tasks":{"targets":["SampleTask"]}}}`)}
	factory["protection/objects/Case.json"] = &fstest.MapFile{Data: []byte(`{"visible":true,"open":true,"objectUse":{"relatable":true},"fields":{"tasks":{"visible":true,"open":true,"settings":{"/relation":{"visible":true,"editable":true}}}}}`)}
	_, err := Load(factory, sourceFiles(map[string]string{"definition/objects/Case.json": `{"relations":{"tasks":{"inverseOf":"case"}}}`}))
	if !errors.Is(err, ErrChangeForbidden) {
		t.Fatalf("new manual binding to protected target accepted: %v", err)
	}
}
func TestRelationIssuesUseSubmittedTargetOrder(t *testing.T) {
	for _, tc := range []struct{ typ, targets, path, code string }{
		{"parent", `["User","Missing"]`, "/relations/link/targets/1", "unknown_relation_target"},
		{"parent", `["User","Cost","User"]`, "/relations/link/targets", "duplicate_relation_target"},
		{"relation", `[]`, "/relations/link/targets", "invalid_target_count"},
		{"relation", `["Cost","User"]`, "/relations/link/targets", "invalid_target_count"},
	} {
		t.Run(tc.targets, func(t *testing.T) {
			_, err := Load(resources.Factory(), sourceFiles(map[string]string{
				"definition/objects/Cost.json": `{"fields":{"link":{"type":"` + tc.typ + `"}},"relations":{"link":{"targets":` + tc.targets + `}}}`,
			}))
			issue, ok := ObjectChangeIssue(err)
			if !ok || issue.Object != "Cost" || issue.Field != "link" || issue.Path != tc.path || issue.Code != tc.code {
				t.Fatalf("issue %+v, error %v", issue, err)
			}
			var location *SourcePathError
			if !errors.As(err, &location) || location.Repairable() {
				t.Fatalf("ambiguous relation error must not trigger automatic repair: %v", err)
			}
		})
	}
}

func TestUnrelatableTargetIdentifiesSubmittedIndex(t *testing.T) {
	defs := compilerDefinitions()
	defs.Protection["objects/Ticket"].ObjectUse.Relatable = false
	_, err := Compile(defs)
	issue, ok := ObjectChangeIssue(err)
	if !ok || issue.Object != "Ticket" || issue.Field != "owner" || issue.Path != "/relations/owner/targets/1" || issue.Code != "invalid_relation_target" {
		t.Fatalf("issue %+v, error %v", issue, err)
	}
}

func TestInvalidInverseEndpoints(t *testing.T) {
	for _, tc := range []struct{ why, fieldType, counterType, inverse, counterTargets, counterSettings string }{
		{"no such field", "relation_many", "relation", "absent", `["Case"]`, ""},
		{"two to-one", "relation", "relation", "owner", `["Case"]`, ""},
		{"target does not point back", "relation_many", "relation", "owner", `["User"]`, ""},
		{"inverse chain", "relation_many", "relation_many", "owner", `["Case"]`, `,"inverseOf":"children"`},
		{"polymorphic owner without this target", "relation_many", "parent", "owner", `["User","Item"]`, ""},
		{"polymorphic inverse", "parent_many", "relation", "owner", `["Case"]`, ""},
	} {
		t.Run(tc.why, func(t *testing.T) {
			_, err := Load(resources.Factory(), sourceFiles(map[string]string{
				"definition/objects/Case.json": `{"fields":{"children":{"type":"` + tc.fieldType + `"}},"relations":{"children":{"targets":["Item"],"inverseOf":"` + tc.inverse + `"}}}`,
				"definition/objects/Item.json": `{"fields":{"owner":{"type":"` + tc.counterType + `"}},"relations":{"owner":{"targets":` + tc.counterTargets + tc.counterSettings + `}}}`,
			}))
			issue, ok := ObjectChangeIssue(err)
			if !ok || issue.Object != "Case" || issue.Field != "children" || issue.Path != "/relations/children/inverseOf" || issue.Code != "invalid_inverse" {
				t.Fatalf("issue %+v, error %v", issue, err)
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

func TestPolymorphicCreationRestriction(t *testing.T) {
	for _, kind := range []string{"parent", "parent_many"} {
		_, err := Load(resources.Factory(), sourceFiles(map[string]string{
			"definition/objects/Case.json": `{}`,
			"definition/objects/Item.json": `{"fields":{"owner":{"type":"` + kind + `","settings":{"disabledCreateTargets":["Project"]}}},"relations":{"owner":{"targets":["Case"]}}}`,
		}))
		issue, ok := ObjectChangeIssue(err)
		if !ok || issue.Path != "/fields/owner/settings/disabledCreateTargets" {
			t.Fatalf("expected an error on the excluded type for %s, got %+v, %v", kind, issue, err)
		}
	}
}
