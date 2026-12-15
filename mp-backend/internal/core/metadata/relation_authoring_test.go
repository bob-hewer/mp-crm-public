package metadata

import (
	"errors"
	"io/fs"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/resources"
)

// Use a separate fixture for a protected relation pair so the shipped
// task definitions and their bindings stay intact.
func relationAuthoringFactory(t *testing.T) fstest.MapFS {
	t.Helper()
	base := resources.Factory()
	files := fstest.MapFS{}
	if err := fs.WalkDir(base, ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := fs.ReadFile(base, path)
		if err != nil {
			return err
		}
		files[path] = &fstest.MapFile{Data: data}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	for name, doc := range map[string]string{
		"definition/objects/SampleTask.json": `{"fields":{"contexts":{"type":"parent_many"}},"relations":{"contexts":{"targets":["Case"]}}}`,
		"protection/objects/SampleTask.json": `{"objectUse":{"relatable":true}}`,
		"definition/objects/Case.json":       `{"fields":{"systemSampleTasks":{"type":"parent_many"},"contact":{"type":"parent"}},"relations":{"systemSampleTasks":{"targets":["SampleTask"]},"contact":{"targets":["User"]}}}`,
		"protection/objects/Case.json":       `{"visible":true,"open":true,"addFields":true,"addRelations":true,"objectUse":{"relatable":true},"fields":{"systemSampleTasks":{"visible":true,"open":true,"settings":{"/type":{"visible":true,"editable":true},"/relation/targets":{"visible":true,"editable":true}}},"contact":{"visible":true,"open":true,"settings":{"/relation/targets":{"visible":true,"editable":true}}}}}`,
	} {
		files[name] = &fstest.MapFile{Data: []byte(doc)}
	}
	return files
}

func TestLoadChecksOnlyNewlyAuthoredRelationTargets(t *testing.T) {
	base := relationAuthoringFactory(t)
	for _, tc := range []struct{ name, object, doc, blocked string }{
		{"custom fixed target", "Issue", `{"fields":{"task":{"type":"relation"}},"relations":{"task":{"targets":["SampleTask"]}}}`, "SampleTask"},
		{"custom polymorphic targets", "Issue", `{"fields":{"context":{"type":"parent_many"}},"relations":{"context":{"targets":["User","SampleTask"]}}}`, "SampleTask"},
		{"new binding on factory object", "Case", `{"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["SampleTask"]}}}`, "SampleTask"},
		{"rebind editable factory relation", "Case", `{"relations":{"contact":{"targets":["SampleTask"]}}}`, "SampleTask"},
		{"add forbidden target to existing allowed binding", "Case", `{"relations":{"contact":{"targets":["User","SampleTask"]}}}`, "SampleTask"},
		{"retype existing factory binding", "Case", `{"fields":{"systemSampleTasks":{"type":"parent"}}}`, "SampleTask"},
		{"unchanged factory binding", "Case", `{"relations":{"systemSampleTasks":{"targets":["SampleTask"]}}}`, ""},
		{"preserve factory target with new authorized target", "Case", `{"relations":{"systemSampleTasks":{"targets":["SampleTask","User"]}}}`, ""},
		{"custom relation to eligible User", "Issue", `{"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, err := Load(base, sourceFiles(map[string]string{"definition/objects/" + tc.object + ".json": tc.doc}))
			if tc.blocked != "" {
				if !errors.Is(err, ErrChangeForbidden) || c != nil || !strings.Contains(err.Error(), tc.blocked) {
					t.Fatalf("expected rejection naming %s, got %v", tc.blocked, err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got := c.Definitions().Objects["SampleTask"].Relations["contexts"].Targets; !slices.Equal(got, []string{"Case"}) {
				t.Fatalf("factory contexts lost: %v", got)
			}
		})
	}
}

func TestRelationTargetCandidatesExcludeUnusableObjects(t *testing.T) {
	base := relationAuthoringFactory(t)
	base["definition/objects/Disabled.json"] = &fstest.MapFile{Data: []byte(`{}`)}
	base["protection/objects/Disabled.json"] = &fstest.MapFile{Data: []byte(`{"objectUse":{"relatable":false,"manualRelationTarget":true}}`)}
	custom := sourceFiles(map[string]string{"definition/objects/Custom.json": `{}`})
	c, err := Load(base, custom)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"Custom", "Group", "Role", "User"}
	got := c.RelationTargetCandidates()
	if !slices.Equal(got, want) {
		t.Fatalf("eligible targets: %v, want %v", got, want)
	}
	got[0] = "changed"
	if !slices.Equal(c.RelationTargetCandidates(), want) {
		t.Fatal("caller mutated the compiled catalog")
	}
}

func TestCardTagCatalogAndFirstObject(t *testing.T) {
	custom := sourceFiles(map[string]string{
		"definition/objects/Tag.json": `{"settings":{"showNavigation":false,"translations":{
			"en":{"label":"Tag","pluralLabel":"Tags","fields":{"name":"Name"}}}},
			"fields":{"name":{"type":"short_text"}}}`,
		"definition/objects/Contact.json": `{"fields":{"tags":{"type":"short_text"},
			"other":{"type":"relation_many"},"crmTags2":{"type":"relation_many","settings":{
				"presentation":{"list":false,"detail":false,"compact":false,"create":false,"copyable":false,"layoutEditor":false}}}},
			"relations":{"other":{"targets":["Tag"]},"crmTags2":{"targets":["Tag"]}}}`,
	})
	c, err := Load(resources.Factory(), custom)
	if err != nil {
		t.Fatal(err)
	}
	if c.ObjectUse("Tag").Navigation || !slices.Contains(c.RelationTargetCandidates(), "Tag") || c.TitleField("Tag") != "name" {
		t.Fatal("the shared tag catalog must be a named relation target outside navigation")
	}
	if !c.IsTagMembership("Contact", "crmTags2") || c.IsTagMembership("Contact", "tags") || c.IsTagMembership("Contact", "other") {
		t.Fatal("ordinary fields and relations must retain their own placement")
	}
}

func TestGeneratedAuditTargetsDoNotRequireManualAuthoringPermission(t *testing.T) {
	base := relationAuthoringFactory(t)
	rule := base["protection/objects/User.json"]
	rule.Data = []byte(strings.Replace(string(rule.Data), `"manualRelationTarget": true`, `"manualRelationTarget": false`, 1))
	c, err := Load(base, sourceFiles(map[string]string{"definition/objects/Custom.json": `{}`}))
	if err != nil {
		t.Fatal(err)
	}
	if got := c.Definitions().Objects["Custom"].Relations["createdBy"].Targets; !slices.Equal(got, []string{"User"}) {
		t.Fatal("generated audit target changed", got)
	}
	if slices.Contains(c.RelationTargetCandidates(), "User") {
		t.Fatal("audit use incorrectly granted manual authoring permission")
	}
}
