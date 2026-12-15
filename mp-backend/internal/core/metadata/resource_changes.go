package metadata

import (
	"encoding/json"
	"fmt"
	"io/fs"
)

// LoadPublication compiles all proposed document changes together, including
// resource policies whose files will first exist after SQL acceptance.
func LoadPublication(factory, custom fs.FS, objects, policies, admin, files, roleFiles map[string]json.RawMessage, roles RoleKeys, catalogChanges ...map[string]json.RawMessage) (*Catalog, error) {
	d, err := readChanges(factory, custom, objects, policies)
	if err != nil {
		return nil, err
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
	for _, changes := range catalogChanges {
		for id, raw := range changes {
			list, err := decodeCatalog(id, raw)
			if err != nil {
				return nil, fmt.Errorf("%w: catalog %s: %w", ErrInvalidChange, id, err)
			}
			if d.OptionCatalogs == nil {
				d.OptionCatalogs = map[string]OptionCatalog{}
			}
			d.OptionCatalogs[id] = list
		}
	}
	return d.compileCatalog(roles)
}
