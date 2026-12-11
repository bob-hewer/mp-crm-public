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
