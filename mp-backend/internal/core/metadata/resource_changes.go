package metadata

import (
	"encoding/json"
	"fmt"
	"io/fs"
)

// LoadPublication compiles all proposed document changes together, including
// resource policies whose files will first exist after SQL acceptance.
func LoadPublication(factory, custom fs.FS, objects, policies, admin, files, roleFiles map[string]json.RawMessage, roles RoleKeys, catalogChanges ...map[string]json.RawMessage) (*Catalog, error) {
	return Compiler{}.LoadPublicationMessages(factory, custom, objects, policies, admin, files, roleFiles, roles, nil, catalogChanges...)
}

func (compiler Compiler) LoadPublicationMessages(factory, custom fs.FS, objects, policies, admin, files, roleFiles map[string]json.RawMessage, roles RoleKeys, messages map[string]json.RawMessage, catalogChanges ...map[string]json.RawMessage) (*Catalog, error) {
	d, err := readChanges(factory, custom, objects, policies, catalogChanges...)
	if err != nil {
		return nil, err
	}
	for locale, raw := range messages {
		if err := readMessages(&d.Messages, locale, raw); err != nil {
			return nil, err
		}
	}
	for ns, changes := range map[string]map[string]json.RawMessage{"admin": admin, "files": files} {
		for key, raw := range changes {
			if !ValidResourceKey(key) {
				return nil, fmt.Errorf("%w: invalid resource key", ErrInvalidChange)
			}
			path := "acl/" + ns + "/" + key + ".json"
			if raw == nil {
				delete(d.instanceResources, path)
				continue
			}
			doc, err := parseFileDocument(path, raw)
			if err != nil {
				return nil, &SourceFileError{File: path, Err: err}
			}
			d.instanceResources[path] = doc
		}
	}
	for key, raw := range roleFiles {
		if !ValidRoleKey(key) {
			return nil, fmt.Errorf("%w: invalid role definition key", ErrInvalidChange)
		}
		if raw == nil {
			delete(d.roleDefinitions, key)
			continue
		}
		t, err := DecodeRoleDefinition(key, raw)
		if err != nil {
			return nil, err
		}
		d.roleDefinitions[key] = t
	}
	return d.compileCatalog(roles, compiler)
}
