package metadata

import (
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/resources"
)

func sourceFiles(files map[string]string) fstest.MapFS {
	out := fstest.MapFS{}
	for name, content := range files {
		out[name] = &fstest.MapFile{Data: []byte(content)}
	}
	return out
}

func sourceFactory() fstest.MapFS {
	return sourceFiles(map[string]string{
		"definition/field-types/text.json": `{"settings":{"label":{"kind":"text"},"exportable":{"kind":"boolean"}},"component":"text","attributes":[{"kind":"text","role":"value","storage":"column","suffix":""}]}`,
		"definition/objects/User.json":     `{"fields":{"email":{"type":"text","settings":{"label":"Email","exportable":false}}},"settings":{"label":"User","visible":false}}`,
		"protection/field-types/text.json": `{"composition":{},"field":{"visible":true,"open":true},"settings":{"default":{"visible":true,"editable":true}}}`,
		"protection/objects/User.json":     `{"visible":true,"open":true,"addFields":true,"settings":{"/settings/label":{"visible":true,"editable":true}},"fields":{"email":{"visible":true,"open":true,"settings":{"/settings/label":{"visible":true,"editable":true}}}}}`,
	})
}

func TestSourceMergePreservesLockedSiblingsAndNewDefinitions(t *testing.T) {
	factory := sourceFactory()
	custom := sourceFiles(map[string]string{
		"definition/objects/User.json":        `{"settings":{"label":"Member"},"fields":{"email":{"settings":{"label":"Mail"}},"alias":{"type":"text"}}}`,
		"definition/field-types/caption.json": `{"component":"plain","attributes":[{"kind":"text","role":"value","storage":"column","suffix":""}]}`,
		"definition/objects/Note.json":        `{"fields":{"title":{"type":"caption"}}}`,
		".gitkeep":                            "",
	})
	definitions, err := readDefinitions(factory, custom)
	if err != nil {
		t.Fatal(err)
	}
	user := definitions.Objects["User"]
	if string(user.Settings["label"]) != `"Member"` || string(user.Settings["visible"]) != "false" {
		t.Fatalf("user settings: %v", user.Settings)
	}
	email := user.Fields["email"]
	if email.Type != "text" || string(email.Settings["label"]) != `"Mail"` || string(email.Settings["exportable"]) != "false" {
		t.Fatalf("email: %+v", email)
	}
	if user.Fields["alias"].Type != "text" || definitions.Objects["Note"].Fields["title"].Type != "caption" || definitions.FieldTypes["caption"].Component != "plain" {
		t.Fatalf("new definitions missing: %+v", definitions)
	}
}

func TestSourceAllowsAbsentOrEmptyCustom(t *testing.T) {
	for _, custom := range []fs.FS{nil, fstest.MapFS{}, sourceFiles(map[string]string{".gitkeep": ""})} {
		definitions, err := readDefinitions(sourceFactory(), custom)
		if err != nil || definitions.Objects["User"].Fields["email"].Type != "text" {
			t.Fatalf("factory metadata: %v %v", definitions, err)
		}
	}
}

func TestSourceRejectsProtectedChangesAndMalformedFiles(t *testing.T) {
	for _, tc := range []struct{ name, path, body, problem string }{

		{"protected structure", "definition/objects/User.json", `{"fields":{"email":{"type":"caption"}}}`, "/fields/email/type"},
		{"protected null", "definition/objects/User.json", `{"fields":{"email":null}}`, "/fields/email"},
		{"protected field map replacement", "definition/objects/User.json", `{"fields":[]}`, "/fields"},
		{"permitted setting deletion", "definition/objects/User.json", `{"settings":{"label":null}}`, "/settings/label"},
		{"type locked by default", "definition/field-types/text.json", `{"component":"plain"}`, "/component"},
		{"custom policy", "protection/objects/User.json", `{"allow":[]}`, "protection"},
		{"duplicate nested keys", "definition/objects/Note.json", `{"settings":{"x":1,"\u0078":2}}`, "duplicate"},
		{"case folded member", "definition/objects/Note.json", `{"fIElds":{"title":{"type":"text"}}}`, "fIElds"},
		{"unknown field member", "definition/objects/Note.json", `{"fields":{"title":{"kind":"text"}}}`, "kind"},
		{"malformed", "definition/objects/Note.json", `{"fields":`, "definition/objects/Note.json"},
		{"trailing", "definition/objects/Note.json", `{}{}`, "definition/objects/Note.json"},
		{"null definition", "definition/objects/User.json", "null", "definition/objects/User.json"},
		{"legacy objects root", "objects/Note.json", `{}`, "objects"},
		{"legacy types root", "field-types/text.json", `{}`, "field-types"},
		{"extra directory", "other/foo.json", `{}`, "other"},
		{"nested directory", "definition/objects/sub/Foo.json", `{}`, "definition/objects/sub"},
		{"wrong extension", "definition/objects/Note.yaml", `{}`, "definition/objects/Note.yaml"},
		{"nonempty marker", ".gitkeep", "payload", ".gitkeep"},
		{"null field on new object", "definition/objects/Note.json", `{"fields":{"title":null}}`, "title"},
		{"escaped protected path", "definition/objects/User.json", `{"settings":{"label/../visible":"changed"}}`, "label"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := readDefinitions(sourceFactory(), sourceFiles(map[string]string{tc.path: tc.body}))
			if err == nil || !strings.Contains(err.Error(), tc.problem) {
				t.Fatalf("expected error mentioning %q, got %v", tc.problem, err)
			}
		})
	}
}

func TestSourceRejectsInvalidPoliciesEvenWithoutOverrides(t *testing.T) {
	for _, tc := range []struct{ name, path, body string }{
		{"orphan", "protection/objects/Missing.json", `{"visible":true}`},
		{"unknown field", "protection/objects/User.json", `{"fields":{"missing":{"visible":true}}}`},
		{"container bypass", "protection/objects/User.json", `{"visible":true,"open":true,"settings":{"/fields":{"visible":true,"editable":true}}}`},
		{"invalid pointer", "protection/objects/User.json", `{"settings":{"/settings/label~x":{"editable":true}}}`},
		{"open hidden", "protection/objects/User.json", `{"open":true}`},
		{"typo", "protection/objects/User.json", `{"visble":true}`},
		{"type composition property", "protection/field-types/text.json", `{"visible":true,"open":true,"settings":{"/component":{"visible":true,"editable":true}}}`},
		{"obsolete type defaults", "protection/field-types/text.json", `{"fieldSettingDefault":{"visible":true,"editable":true}}`},
		{"old policy", "protection/objects/User.json", `{"allow":[]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := sourceFactory()
			f[tc.path] = &fstest.MapFile{Data: []byte(tc.body)}
			if _, err := readDefinitions(f, nil); err == nil {
				t.Fatal("accepted invalid protection document")
			}
		})
	}
}

func TestSourceRejectsSymlinkFilesAndDirectories(t *testing.T) {
	for _, asDir := range []bool{false, true} {
		base := t.TempDir()
		if err := os.Mkdir(filepath.Join(base, "definition"), 0700); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(base, "definition", "objects")
		if !asDir {
			if err := os.Mkdir(path, 0700); err != nil {
				t.Fatal(err)
			}
			path = filepath.Join(path, "User.json")
		}
		if err := os.Symlink(t.TempDir(), path); err != nil {
			t.Fatal(err)
		}
		if _, err := readDefinitions(sourceFactory(), os.DirFS(base)); err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Fatalf("accepted symlink or unexpected error: %v", err)
		}
	}
}

func TestLoadFactoryAndCustomReferencesTogether(t *testing.T) {
	custom := sourceFiles(map[string]string{
		"definition/objects/Ticket.json":  `{"fields":{"title":{"type":"short_text"}}}`,
		"definition/objects/Contact.json": `{"fields":{"lastTicket":{"type":"relation"}},"relations":{"lastTicket":{"targets":["Ticket"]}}}`,
	})
	catalog, err := Load(resources.Factory(), custom)
	if err != nil {
		t.Fatal(err)
	}
	defs := catalog.Definitions()
	if got := defs.Objects["Contact"].Relations["lastTicket"].Targets; len(got) != 1 || got[0] != "Ticket" {
		t.Fatalf("custom reference was not compiled: %v", got)
	}
	if got := defs.Objects["Ticket"].Fields["createdAt"].Type; got != "createdAt" {
		t.Fatalf("custom object audit type: %q", got)
	}
}

func TestLoadNeverOpensFactoryCredentialsOrAuditMetadata(t *testing.T) {
	for _, tc := range []struct{ name, path, body string }{
		{"credential settings", "definition/objects/User.json", `{"fields":{"passwordHash":{"settings":{"exportable":true}}}}`},
		{"credential type", "definition/objects/User.json", `{"fields":{"passwordHash":{"type":"short_text"}}}`},
		{"bind existing field", "definition/objects/User.json", `{"relations":{"passwordHash":{"targets":["User"]}}}`},
		{"extend existing audit", "definition/objects/User.json", `{"fields":{"updatedBy":{"settings":{"label":"Editor"}}}}`},
		{"declare audit on new object", "definition/objects/Ticket.json", `{"fields":{"createdAt":{"type":"createdAt"}}}`},
		{"rebind audit on new object", "definition/objects/Ticket.json", `{"relations":{"createdBy":{"targets":["Ticket"]}}}`},
		{"redefine audit type", "definition/field-types/createdBy.json", `{"component":"custom"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, err := Load(resources.Factory(), sourceFiles(map[string]string{tc.path: tc.body}))
			switch tc.name {
			case "credential type", "bind existing field", "declare audit on new object", "rebind audit on new object":
				if err != nil {
					t.Fatal(err)
				}
				user := c.Definitions().Objects["User"]
				if !user.Fields["passwordHash"].IsCredential() {
					t.Fatal("credential was retyped")
				}
				if _, ok := user.Relations["passwordHash"]; ok {
					t.Fatal("credential gained a relation")
				}
				if field, _, exists := c.RecordField("Ticket", "createdAt"); exists && field.Type != "createdAt" {
					t.Fatal("audit changed type")
				}
				if targets := c.RelationTargets("Ticket", "createdBy"); len(targets) > 0 && !slices.Equal(targets, []string{"User"}) {
					t.Fatal("audit was rebound")
				}
			default:
				if err == nil || c != nil {
					t.Fatalf("invalid definition accepted: %v", err)
				}
			}
		})
	}
}

func TestSourceMergesAllowedStructuredSettingWithoutLosingKeysOrPrecision(t *testing.T) {
	factory := sourceFactory()
	factory["definition/objects/Note.json"] = &fstest.MapFile{Data: []byte(`{"settings":{"a/b~c":{"a":1,"b":2}}}`)}
	factory["protection/objects/Note.json"] = &fstest.MapFile{Data: []byte(`{"visible":true,"open":true,"settings":{"/settings/a~1b~0c":{"visible":true,"editable":true}}}`)}
	custom := sourceFiles(map[string]string{
		"definition/objects/Note.json": `{"settings":{"a/b~c":{"a":10000000000000000001}}}`,
	})
	d, err := readDefinitions(factory, custom)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(d.Objects["Note"].Settings["a/b~c"]); got != `{"a":10000000000000000001,"b":2}` {
		t.Fatalf("merged structured setting: %s", got)
	}
	if ft := d.FieldTypes["text"]; ft.Component != "text" || len(ft.Attributes) != 1 || ft.Attributes[0].Role != "value" {
		t.Fatalf("type settings: %+v", ft)
	}
}

func TestManagerAccessSurvivesReceiptAndDoesNotAffectRecordValues(t *testing.T) {
	custom := sourceFiles(map[string]string{"definition/objects/Ticket.json": `{"fields":{"title":{"type":"short_text"}}}`})
	c, err := Load(resources.Factory(), custom)
	if err != nil {
		t.Fatal(err)
	}
	if got := c.ObjectAccess("User"); !got.Visible || got.Open {
		t.Fatalf("User: %+v", got)
	}
	if got := c.FieldAccess("User", "login"); !got.Visible || got.Open {
		t.Fatalf("login: %+v", got)
	}
	if got := c.FieldAccess("User", "passwordHash"); got.Visible || got.Open {
		t.Fatalf("credential config exposed: %+v", got)
	}
	if _, ok := c.Definitions().Objects["User"].Fields["passwordHash"]; !ok {
		t.Fatal("manager protection removed a record field")
	}
	if got := c.FieldSetting("Ticket", "title", "/settings/label"); !got.Visible || !got.Editable {
		t.Fatalf("unset declared field setting: %+v", got)
	}
	if got := c.FieldSetting("Ticket", "title", "/settings/missing"); got.Visible || got.Editable {
		t.Fatalf("undeclared setting: %+v", got)
	}
	snapshot := c.Definitions()
	replay, err := Compile(snapshot)
	if err != nil || replay.Digest() != c.Digest() {
		t.Fatalf("policy receipt roundtrip: %v", err)
	}
	policy := snapshot.Protection["objects/User"]
	policy.Visible = false
	snapshot.Protection["objects/User"] = policy
	changed, err := Compile(snapshot)
	if err != nil || changed.Digest() == c.Digest() || !c.ObjectAccess("User").Visible {
		t.Fatalf("policy mutation or revision: %v", err)
	}
}
