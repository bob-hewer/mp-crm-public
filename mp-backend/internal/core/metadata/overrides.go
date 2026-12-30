package metadata

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"reflect"
	"slices"
	"strings"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/utils/jsonutil"
)

// Filtering and merging share the same property rules as editor protection.
// First check the shape and field types, even for properties filtered below.
// A malformed override must not look like a successful edit.
func filterObjectDocument(base, patch document, d Definitions, object string, added map[string]bool) (document, document, error) {
	if err := validateObjectInput(d, object, patch); err != nil {
		return nil, nil, err
	}
	before, factoryObject := d.Objects[object]
	changes := cloneDocument(patch)
	for _, group := range []string{"fields", "relations"} {
		m, _ := changes[group].(document)
		for _, audit := range auditFields {
			delete(m, audit)
		}
	}
	combined := cloneDocument(base)
	if factoryObject {
		if err := mergeOverride(combined, changes, d.Protection["objects/"+object], added); err != nil {
			return nil, nil, err
		}
	} else {
		mergeSchemaDocument(combined, changes)
	}
	delta := difference(base, combined, false)
	fields, _ := delta["fields"].(document)
	relations, _ := delta["relations"].(document)
	originalFields, _ := base["fields"].(document)
	originalRelations, _ := base["relations"].(document)
	newFields, _ := combined["fields"].(document)
	names := map[string]bool{}
	for k := range fields {
		names[k] = true
	}
	for k := range relations {
		names[k] = true
	}
	for _, name := range slices.Sorted(maps.Keys(names)) {
		changes, _ := fields[name].(document)
		changes = maps.Clone(changes)
		if changes == nil {
			changes = document{}
		}
		if r, ok := relations[name]; ok {
			changes["relation"] = r
		}
		initial, _ := originalFields[name].(document)
		prior := cloneDocument(initial)
		if old, ok := originalRelations[name]; ok {
			prior["relation"] = old
		}
		fld, _ := newFields[name].(document)
		typ, _ := fld["type"].(string)
		types := []string{typ}
		if old := before.Fields[name].Type; old != "" && old != typ {
			types = append(types, old)
		}
		for _, typ := range types {
			rule := d.Protection["field-types/"+typ]
			if !rule.Visible || !rule.Open {
				changes = document{}
				break
			}
			merged := cloneDocument(prior)
			access := overrideAccess{rules: rule.Settings, fallback: rule.SettingDefault, fieldRoot: true}
			if err := access.merge(merged, changes, ""); err != nil {
				return nil, nil, err
			}
			changes = difference(prior, merged, false)
		}
		// This constructor-only property must survive reload of an instance
		// scalar. Manager requests are checked before reaching the loader.
		if settings, ok := changes["settings"].(document); ok && settings["hidden"] == true && initial == nil {
			submitted, _ := fld["settings"].(document)
			service, _ := submitted["workflowService"].(document)
			if _, explicit := service["publishExternal"].(bool); explicit {
				settings["workflowService"] = service
			}
		}
		delete(fields, name)
		delete(relations, name)
		if rel, ok := changes["relation"]; ok {
			if relations == nil {
				relations = document{}
				delta["relations"] = relations
			}
			relations[name] = rel
			delete(changes, "relation")
		}
		if len(changes) > 0 {
			if fields == nil {
				fields = document{}
				delta["fields"] = fields
			}
			fields[name] = changes
		} else if originalFields[name] == nil {
			delete(added, name)
		}
	}
	if len(fields) == 0 {
		delete(delta, "fields")
	}
	if len(relations) == 0 {
		delete(delta, "relations")
	}
	applied := cloneDocument(base)
	// The filtered paths have already passed both policy layers. The ordinary
	// schema merge keeps defaultValue:null as a real value.
	mergeSchemaDocument(applied, delta)
	if factoryObject && len(delta) == 0 {
		delta = nil
	}
	return applied, delta, nil
}

// Type declarations and factory protection serve different purposes. Reject
// malformed input before discarding well-formed protected properties.
func validateObjectInput(d Definitions, object string, patch document) error {
	var submitted Object
	if err := decodeSource(patch, &submitted); err != nil {
		return err
	}
	before, factoryObject := d.Objects[object]
	for _, field := range slices.Sorted(maps.Keys(submitted.Fields)) {
		f := submitted.Fields[field]
		typ := f.Type
		if typ == "" {
			fields, _ := patch["fields"].(document)
			doc, _ := fields[field].(document)
			if _, present := doc["type"]; present {
				return AtSourcePath("/fields/"+escapePointer(field)+"/type", expectedSettingType("text", fmt.Errorf("expected a field type")))
			}
		}
		if typ == "" {
			typ = before.Fields[field].Type
			if isAuditField(field) {
				typ = field
			}
		}
		ft, ok := d.FieldTypes[typ]
		if !ok {
			return AtSourcePath("/fields/"+escapePointer(field)+"/type", InvalidSetting("unknown_field_type", nil, fmt.Errorf("unknown field type %q", typ)))
		}
		for _, key := range slices.Sorted(maps.Keys(f.Settings)) {
			v, err := jsonutil.ParseValue(f.Settings[key])
			if err != nil {
				return err
			}
			if _, declared := ft.Settings[key]; key == "defaultValue" && v == nil && declared {
				continue
			}
			if f.Type == before.Fields[field].Type || f.Type == "" {
				if changes, ok := v.(document); ok {
					if prior, err := jsonutil.ParseObject(before.Fields[field].Settings[key]); err == nil {
						mergeSchemaDocument(prior, changes)
						v = prior
					}
				}
			}
			if key == "optionSource" {
				if src, _ := v.(document); src["catalogId"] == TagCatalogID {
					return AtSourcePath(SourcePointer("fields", field, "settings", key), InvalidSetting("invalid_option_source", nil, fmt.Errorf("reserved system tag catalog")))
				}
			}
			if err := validateSetting(ft.Settings, key, v); err != nil {
				return prefixSourcePath("/fields/"+escapePointer(field)+"/settings/"+escapePointer(key), err)
			}
		}
	}
	for _, k := range slices.Sorted(maps.Keys(submitted.Settings)) {
		raw := submitted.Settings[k]
		if factoryObject {
			if k == "deleted" {
				return AtSourcePath("/settings/deleted", ErrChangeForbidden)
			}
			if _, standard := baseObjectSettings[k]; !standard && before.Settings[k] == nil {
				_, declared := d.Protection["objects/"+object].Settings["/settings/"+escapePointer(k)]
				if !declared {
					return AtSourcePath("/settings/"+escapePointer(k), fmt.Errorf("unknown factory object setting"))
				}
			}
		}
		if raw == nil || string(raw) == "null" {
			return AtSourcePath("/settings/"+escapePointer(k), fmt.Errorf("removal is not allowed"))
		}
		if _, ok := baseObjectSettings[k]; ok {
			v, err := jsonutil.ParseValue(raw)
			if err != nil {
				return err
			}
			if err := validateObjectSetting(k, v); err != nil {
				return prefixSourcePath("/settings/"+escapePointer(k), err)
			}
		}
	}
	return nil
}

func cloneDocument(d document) document {
	if d == nil {
		return document{}
	}
	return cloneValue(d).(document)
}
func cloneValue(v any) any {
	switch v := v.(type) {
	case document:
		n := make(document, len(v))
		for k, child := range v {
			n[k] = cloneValue(child)
		}
		return n
	case []any:
		n := make([]any, len(v))
		for i, child := range v {
			n[i] = cloneValue(child)
		}
		return n
	default:
		return v
	}
}
func mergeSchemaDocument(d, patch document) {
	for k, v := range patch {
		if obj, ok := v.(document); ok {
			prior, ok := d[k].(document)
			if !ok {
				prior = document{}
				d[k] = prior
			}
			mergeSchemaDocument(prior, obj)
		} else {
			d[k] = v
		}
	}
}

func ObjectOverride(factory fs.FS, object string, submitted json.RawMessage) (json.RawMessage, error) {
	return ObjectOverrideLayers(factory, nil, object, submitted)
}
func ObjectOverrideLayers(factory, custom fs.FS, object string, submitted json.RawMessage) (json.RawMessage, error) {
	out, err := ObjectOverrides(factory, custom, map[string]json.RawMessage{object: submitted})
	return out[object], err
}
func ObjectOverrides(factory, custom fs.FS, objects map[string]json.RawMessage) (map[string]json.RawMessage, error) {
	return objectOverrides(factory, custom, objects, nil)
}

// ManagerOverrides resolves submitted group identities against the active
// revision, independently of any unaccepted changes on disk.
func (c *Catalog) ManagerOverrides(factory, custom fs.FS, objects map[string]json.RawMessage) (map[string]json.RawMessage, error) {
	for _, key := range slices.Sorted(maps.Keys(objects)) {
		if c.ObjectDeleted(key) {
			return nil, AtObjectSource(key, InvalidSetting("reserved_name", nil, ErrInvalidChange))
		}
	}
	return objectOverrides(factory, custom, objects, c)
}

func objectOverrides(factory, custom fs.FS, objects map[string]json.RawMessage, active *Catalog) (map[string]json.RawMessage, error) {
	candidate, err := readChanges(factory, custom, objects, nil)
	if err != nil {
		return nil, err
	}
	out := map[string]json.RawMessage{}
	for object, raw := range objects {
		if active != nil && candidate.Objects[object].Deleted() && !active.ObjectSetting(object, "/settings/deleted").Editable {
			return nil, AtObjectSource(object, AtSourcePath("/settings/deleted", ErrChangeForbidden))
		}
		out[object], err = encodeOverride(object, candidate.overrides[object], raw, active)
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

// NormalizeObjectColor applies the palette to the object's own appearance.
// Choice lists, field defaults and nested configuration keep their own colors.
func NormalizeObjectColor(doc map[string]any) bool {
	settings, _ := doc["settings"].(document)
	color, _ := settings["color"].(string)
	if key := fieldtypes.ObjectPaletteColor(color); key != color {
		settings["color"] = key
		return true
	}
	return false
}

// Preserve the input bytes when the author supplied an already minimal
// document. New instance objects retain their structure and formatting.
func encodeOverride(object string, d document, input json.RawMessage, active *Catalog) (json.RawMessage, error) {
	if d == nil {
		return nil, nil
	}
	NormalizeObjectColor(d)
	if err := fillIndexGroupIDs(object, d, active); err != nil {
		return nil, AtObjectSource(object, err)
	}
	raw, err := parseSourceDocument(input)
	if err != nil {
		return nil, err
	}
	if reflect.DeepEqual(d, raw) {
		return bytes.Clone(input), nil
	}
	return json.Marshal(d)
}

// NormalizeOverrides returns only replacements that must actually be written
// through the publisher's journal. A nil map value removes the custom file.
func NormalizeOverrides(factory, custom fs.FS) (objects, policies map[string]json.RawMessage, err error) {
	return Compiler{}.NormalizeOverridesWithRoleKeys(factory, custom, nil)
}

// NormalizeOverridesWithRoleKeys writes minimal object ACL replacements under their stable role keys.
func NormalizeOverridesWithRoleKeys(factory, custom fs.FS, roles RoleKeys) (objects, policies map[string]json.RawMessage, err error) {
	return Compiler{}.NormalizeOverridesWithRoleKeys(factory, custom, roles)
}
func (compiler Compiler) NormalizeOverridesWithRoleKeys(factory, custom fs.FS, roles RoleKeys) (objects, policies map[string]json.RawMessage, err error) {
	src, err := readChanges(factory, custom, nil, nil)
	if err != nil {
		return nil, nil, err
	}
	objects = map[string]json.RawMessage{}
	policies = map[string]json.RawMessage{}
	if custom == nil {
		return objects, policies, nil
	}
	for key, delta := range src.overrides {
		raw, err := fs.ReadFile(custom, "definition/objects/"+key+".json")
		if err != nil {
			return nil, nil, err
		}
		next, err := encodeOverride(key, delta, raw, nil)
		if err != nil {
			return nil, nil, err
		}
		if !bytes.Equal(raw, next) {
			objects[key] = next
		}
	}
	files, err := fs.ReadDir(custom, ObjectACLDirectory)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, nil, err
	}
	if len(files) == 0 && len(src.installationObjects) == 0 {
		return objects, policies, nil
	}
	catalog, err := src.compileCatalog(roles, compiler)
	if err != nil {
		return nil, nil, err
	}
	policies, err = catalog.InitialObjectPolicies()
	if err != nil {
		return nil, nil, err
	}
	for _, file := range files {
		key := strings.TrimSuffix(file.Name(), ".json")
		raw, err := readDocument(custom, ObjectACLPath(key))
		if err != nil {
			return nil, nil, err
		}
		effective, _ := catalog.ObjectACL(key)
		next, err := catalog.ACLOverride(key, catalog.WithFactoryGeneral(effective))
		if err != nil {
			return nil, nil, err
		}
		if next != nil {
			doc, err := jsonutil.ParseObject(next)
			if err != nil {
				return nil, nil, err
			}
			if reflect.DeepEqual(raw, doc) {
				continue
			}
		}
		policies[key] = next
	}
	return objects, policies, nil
}
