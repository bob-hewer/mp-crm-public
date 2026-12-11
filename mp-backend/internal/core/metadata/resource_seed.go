package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
)

// SeedRoleResources returns custom file replacements for new roles. Even a
// resource with no grants gets an explicit empty role entry. The caller supplies
// the new role’s materialized settings.
func (c *Catalog) SeedRoleResources(roles RoleKeys, newKeys []string, template RoleTemplate, source map[string][]byte) (admin, files map[string]json.RawMessage, err error) {
	if len(newKeys) == 0 {
		return nil, nil, nil
	}
	idx, err := indexRoleKeys(roles)
	if err != nil {
		return nil, nil, err
	}
	for _, key := range newKeys {
		if idx.byKey[key] == "" || key == GeneralRoleKey {
			return nil, nil, fmt.Errorf("unknown or reserved new role %q", key)
		}
	}
	build := func(namespace string) (map[string]json.RawMessage, error) {
		changes := map[string]json.RawMessage{}
		for _, resource := range slices.Sorted(maps.Keys(c.resourcePolicies[namespace])) {
			file := "acl/" + namespace + "/" + resource + ".json"
			doc, err := idx.resourceOverride(source, file)
			if err != nil {
				return nil, err
			}
			actions, err := template.ResourcePolicy(namespace, resource, slices.Collect(maps.Keys(c.resourcePolicies[namespace][resource])))
			if err != nil {
				return nil, err
			}
			added := false
			for _, key := range newKeys {
				if _, exists := doc[key]; exists {
					continue
				}
				doc[key] = actions
				added = true
			}
			if added {
				changes[resource], err = json.Marshal(doc)
				if err != nil {
					return nil, err
				}
			}
		}
		return changes, nil
	}
	if admin, err = build("admin"); err != nil {
		return nil, nil, err
	}
	files, err = build("files")
	return admin, files, err
}

// A legacy UUID-indexed document and role-key members cannot coexist in a
// single file. Preserve every grant and tombstone when extending a legacy file.
func (roles roleKeyIndex) groupResourceACL(doc document) (document, error) {
	grants, ok := doc["grants"].(document)
	if !ok || len(doc) != 1 {
		return nil, fmt.Errorf("invalid legacy resource grants")
	}
	out := document{}
	for path, body := range grants {
		id, action, ok := strings.Cut(path, "/")
		if !ok || !validIdentifier(action, fieldName) {
			return nil, fmt.Errorf("invalid legacy resource action")
		}
		key := roles.byID[id]
		if key == "" {
			return nil, fmt.Errorf("unknown role for legacy resource action")
		}
		childDocument(out, key)[action] = body
	}
	return out, nil
}

func (idx roleKeyIndex) resourceOverride(source map[string][]byte, file string) (document, error) {
	raw := source[file]
	if raw == nil {
		return document{}, nil
	}
	doc, err := parseFileDocument(file, raw)
	if err == nil {
		if _, legacy := doc["grants"]; legacy {
			doc, err = idx.groupResourceACL(doc)
		}
	}
	if err != nil {
		return nil, &SourceFileError{File: file, Err: err}
	}
	return doc, nil
}

// MigrateRoleResources keeps independent operator edits to resource grants.
// Every migrated action is pinned explicitly: an empty object grants and a
// null value revokes, including when a future factory policy changes.
func (c *Catalog) MigrateRoleResources(roles RoleKeys, key string, old, next RoleTemplate, source map[string][]byte, materialize bool) (admin, files map[string]json.RawMessage, err error) {
	mode := migrateChangedActions
	if materialize {
		mode = pinCurrentActions
	}
	return c.writeRoleResources(roles, key, old, next, source, mode)
}

// MaterializeRoleResources pins the chosen General definition on installation.
// Explicit operator decisions in supplied custom files take precedence per action.
func (c *Catalog) MaterializeRoleResources(roles RoleKeys, key string, t RoleTemplate, source map[string][]byte) (admin, files map[string]json.RawMessage, err error) {
	if err := c.ValidateRoleResources(t); err != nil {
		return nil, nil, err
	}
	return c.writeRoleResources(roles, key, RoleTemplate{}, t, source, fillUnauthoredActions)
}

type resourceWriteMode uint8

const (
	migrateChangedActions resourceWriteMode = iota
	pinCurrentActions
	fillUnauthoredActions
)

func (c *Catalog) writeRoleResources(roles RoleKeys, key string, old, next RoleTemplate, source map[string][]byte, mode resourceWriteMode) (admin, files map[string]json.RawMessage, err error) {
	idx, err := indexRoleKeys(roles)
	if err != nil {
		return nil, nil, err
	}
	id := idx.byKey[key]
	if id == "" {
		return nil, nil, fmt.Errorf("unknown role %q", key)
	}
	build := func(space string, previous, updated map[string]map[string]bool) (map[string]json.RawMessage, error) {
		changes := map[string]json.RawMessage{}
		for _, res := range slices.Sorted(maps.Keys(c.resourcePolicies[space])) {
			prior, desired := previous[res], updated[res]
			if mode == migrateChangedActions && maps.Equal(prior, desired) {
				continue
			}
			policy := c.resourcePolicies[space][res]
			file := "acl/" + space + "/" + res + ".json"
			doc, err := idx.resourceOverride(source, file)
			if err != nil {
				return nil, err
			}
			actions := childDocument(doc, key)
			for op, grants := range policy {
				if mode == migrateChangedActions && prior[op] == desired[op] {
					continue
				}
				enabled := grants[id]
				if mode == fillUnauthoredActions {
					value, authored := actions[op]
					if authored {
						enabled = value != nil
					} else {
						enabled = desired[op]
					}
				} else if enabled == prior[op] {
					enabled = desired[op]
				}
				if enabled {
					actions[op] = document{}
				} else {
					actions[op] = nil
				}
			}
			raw, err := json.Marshal(doc)
			if err != nil {
				return nil, err
			}
			changes[res] = raw
		}
		return changes, nil
	}
	if admin, err = build("admin", old.Admin, next.Admin); err != nil {
		return nil, nil, err
	}
	files, err = build("files", old.Files, next.Files)
	return admin, files, err
}

// ResetResourcePolicy materializes the effective factory grants after an
// operator removes an installation override. Old delegated grants must expire.
func (c *Catalog) ResetResourcePolicy(space, name string, roles RoleKeys) (json.RawMessage, error) {
	policy, ok := c.resourcePolicies[space][name]
	if !ok {
		return nil, nil
	}
	idx, err := indexRoleKeys(roles)
	if err != nil {
		return nil, err
	}
	doc := document{}
	for key, id := range idx.byKey {
		actions := childDocument(doc, key)
		for op, grants := range policy {
			if grants[id] {
				actions[op] = document{}
			} else {
				actions[op] = nil
			}
		}
	}
	return json.Marshal(doc)
}

// ValidateRoleResources checks role settings submitted against the currently
// published resource catalog. Historical factory baselines used during upgrades
// can have a different resource inventory and are decoded separately.
func (c *Catalog) ValidateRoleResources(t RoleTemplate) error {
	for _, ns := range []string{"admin", "files"} {
		authored := t.Admin
		if ns == "files" {
			authored = t.Files
		}
		actual := c.resourcePolicies[ns]
		for _, res := range slices.Sorted(maps.Keys(authored)) {
			if actual[res] == nil {
				return AtSourcePath("/"+ns+"/"+escapePointer(res), fmt.Errorf("unknown resource"))
			}
		}
		for _, res := range slices.Sorted(maps.Keys(actual)) {
			if _, err := t.ResourcePolicy(ns, res, slices.Collect(maps.Keys(actual[res]))); err != nil {
				return AtSourcePath("/"+ns+"/"+escapePointer(res), err)
			}
		}
	}
	return nil
}
