package metadata

import (
	"encoding/json"
	"errors"
	"io/fs"
	"testing"
	"testing/fstest"

	"mpcrm/resources"
)

func TestRoleFilesAreValidatedAndFenceTheCatalog(t *testing.T) {
	f := resources.Factory()
	raw, err := fs.ReadFile(f, GeneralRoleTemplatePath)
	if err != nil {
		t.Fatal(err)
	}
	const key = "sales"
	const id = "c4386bc8-5c7e-435b-a571-caf342590f27"
	path := RoleDefinitionPath(key)
	custom := fstest.MapFS{path: {Data: raw}}
	if _, err := Load(f, custom); err == nil {
		t.Fatal("unregistered role file accepted")
	}
	roles := RoleKeys{key: id}
	current, err := LoadWithRoleKeys(f, custom, roles)
	if err != nil {
		t.Fatal(err)
	}
	noRole, err := LoadWithRoleKeys(f, nil, roles)
	if err != nil {
		t.Fatal(err)
	}
	if current.Digest() == noRole.Digest() || current.Definitions().RoleDefinitionsDigest == "" {
		t.Fatal("role definition not in accepted digest")
	}
	next, err := DecodeRoleDefinition(key, raw)
	if err != nil {
		t.Fatal(err)
	}
	next.Objects.Actions["update"] = "none"
	changed, err := json.Marshal(next)
	if err != nil {
		t.Fatal(err)
	}
	update, err := LoadPublication(f, custom, nil, nil, nil, nil, map[string]json.RawMessage{key: changed}, roles)
	if err != nil {
		t.Fatal(err)
	}
	if current.Digest() == update.Digest() {
		t.Fatal("updated actions not in catalog receipt")
	}
	removed, err := LoadPublication(f, custom, nil, nil, nil, nil, map[string]json.RawMessage{key: nil}, roles)
	if err != nil || removed.Digest() != noRole.Digest() {
		t.Fatal("role removal not applied", err)
	}
	var object map[string]any
	if err := json.Unmarshal(raw, &object); err != nil {
		t.Fatal(err)
	}
	object[RoleFactoryBaseKey] = next
	baseline, err := json.Marshal(object)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := DecodeRoleDefinition(key, baseline); err == nil {
		t.Fatal("non-General role supplied factory baseline")
	}
	base, err := LoadPublication(f, nil, nil, nil, nil, nil, map[string]json.RawMessage{"general": raw}, nil)
	if err != nil {
		t.Fatal(err)
	}
	g, err := LoadPublication(f, nil, nil, nil, nil, nil, map[string]json.RawMessage{"general": baseline}, nil)
	if err != nil || g.Digest() != base.Digest() {
		t.Fatal("General baseline affected runtime grants", err)
	}
	object[RoleFactoryBaseKey] = map[string]any{"invalid": true}
	broken, _ := json.Marshal(object)
	_, err = DecodeRoleDefinition("general", broken)
	var item *SourceFileError
	var loc *SourcePathError
	if !errors.As(err, &item) || !errors.As(err, &loc) || item.File != GeneralRoleTemplatePath || loc.Path != "/$factoryBase" {
		t.Fatal("unlocated invalid baseline", err)
	}
}

func TestProtectedGrantTemplateUpgrade(t *testing.T) {
	recipe, err := ReadGeneralRoleTemplate(resources.Factory())
	if err != nil {
		t.Fatal(err)
	}
	const action = "protected_fields"
	if recipe.Objects.Actions[action] != "none" {
		t.Errorf("factory default %q", recipe.Objects.Actions[action])
	}

	encode := func(value any) []byte {
		t.Helper()
		raw, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	legacy := recipe.clone()
	delete(legacy.Objects.Actions, action)
	oldGeneral := map[string]any{"FormatVersion": 1, "RevisionVersion": 17, "objects": legacy.Objects, "admin": legacy.Admin, "files": legacy.Files, RoleFactoryBaseKey: legacy}
	for key, raw := range map[string][]byte{"general": encode(oldGeneral), "sales": encode(legacy)} {
		got, err := DecodeRoleDefinition(key, raw)
		if err != nil || got.Objects.Actions[action] != "none" {
			t.Errorf("%s upgrade: %q, %v", key, got.Objects.Actions[action], err)
		}
	}
	for _, scope := range []string{"none", "all", "own", "group", "", "read"} {
		recipe.Objects.Actions[action] = scope
		_, err := DecodeRoleDefinition("sales", encode(recipe))
		if (scope == "none" || scope == "all") != (err == nil) {
			t.Errorf("scope %q: %v", scope, err)
		}
	}
	delete(legacy.Objects.Actions, "read")
	if _, err := DecodeRoleDefinition("sales", encode(legacy)); err == nil {
		t.Fatal("missing pre-existing action accepted")
	}
}

// P0: a pre-upgrade role and General's previous factory baseline can both
// carry the old independent deletion grants.
func TestLegacyRoleDefinitionMergesDeletionGrants(t *testing.T) {
	recipe, err := ReadGeneralRoleTemplate(resources.Factory())
	if err != nil {
		t.Fatal(err)
	}
	recipe.Objects.Actions["delete"] = "own"
	recipe.Objects.Actions["archive"] = "none"
	recipe.Objects.Actions["restore"] = "all"
	raw, err := json.Marshal(recipe)
	if err != nil {
		t.Fatal(err)
	}
	loaded, err := DecodeRoleDefinition("sales", raw)
	if err != nil {
		t.Fatal(err)
	}
	actions := loaded.Objects.Actions
	if actions["delete"] != "all" || actions["archive"] != "" || actions["restore"] != "" {
		t.Fatal("unexpected actions after upgrade", actions)
	}
}
