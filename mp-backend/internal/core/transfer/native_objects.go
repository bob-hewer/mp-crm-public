package transfer

import (
	"encoding/json"
	"maps"
	"reflect"
	"slices"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

func sourceObject(current *metadata.Catalog, files map[string][]byte, key string) (map[string]any, error) {
	file := "definition/objects/" + key + ".json"
	if files[file] == nil && !current.InstanceObject(key) {
		return map[string]any{}, nil
	}
	doc, _, _, err := metadata.DecodeSourceFile(file, files[file])
	if err != nil {
		return nil, records.ErrUnavailable
	}
	metadata.NormalizeCreationSettings(doc)
	prepareObjectDocument(doc)
	return doc, nil
}

// Compare the local and incoming documents in the same representation so
// reimporting an RGB-based archive after a palette upgrade remains a no-op.
func prepareObjectDocument(doc map[string]any) {
	settings, _ := doc["settings"].(map[string]any)
	if value, ok := settings["color"].(string); ok {
		settings["color"] = fieldtypes.ObjectPaletteColor(value)
	}
	// Group identifiers are local to the destination object. The manager
	// preserves IDs by member set when editing and allocates new ones on create.
	indexes, _ := settings["indexes"].(map[string]any)
	groups, _ := indexes["groups"].([]any)
	for _, entry := range groups {
		group, _ := entry.(map[string]any)
		delete(group, "id")
	}
}

// Reconcile authored members by technical key. An absent member never removes
// local configuration, even when the input is a partial object document.
func (out *NativeReview) mergeObjects(current *metadata.Catalog, objects map[string]json.RawMessage, keepExisting []string, packaged map[string]json.RawMessage) (ImportDefinitions, error) {
	return out.mergeSelected(current, objects, keepExisting, packaged, nil)
}

func (out *NativeReview) mergeSelected(current *metadata.Catalog, objects map[string]json.RawMessage, keepExisting []string, packaged map[string]json.RawMessage, choices Choices) (ImportDefinitions, error) {
	changes := ImportDefinitions{Objects: map[string]json.RawMessage{}, Catalogs: map[string]json.RawMessage{}}
	keep := map[string]bool{}
	for _, key := range keepExisting {
		if objects[key] == nil || keep[key] || !current.InstanceObject(key) {
			return ImportDefinitions{}, &records.FieldError{Path: "/keepExisting", Code: "incompatible_mapping"}
		}
		keep[key] = true
	}
	files := current.SourceFiles()
	var installed map[string]metadata.OptionCatalog
	catalogIssues := map[string]string{}
	references := map[string]string{}
	if choices != nil && len(packaged) > 0 {
		installed = current.Definitions().OptionCatalogs
		var err error
		packaged, references, err = alignCatalogs(installed, packaged)
		if err != nil {
			return ImportDefinitions{}, err
		}
	}
	for _, key := range slices.Sorted(maps.Keys(objects)) {
		if !metadata.ValidObjectKey(key) {
			return ImportDefinitions{}, records.ErrInvalid
		}
		_, exists := current.ObjectACL(key)
		if exists && (!current.InstanceObject(key) && choices == nil || !current.ObjectAccess(key).Open) {
			return ImportDefinitions{}, metadata.ErrChangeForbidden
		}
		input, err := jsonutil.ParseObject(objects[key])
		if err != nil {
			return ImportDefinitions{}, records.ErrInvalid
		}
		_, retired := metadata.UpgradeCreationSettings(key, input)
		prepareObjectDocument(input)
		local := map[string]any{}
		if exists {
			local, err = sourceObject(current, files, key)
			if err != nil {
				return ImportDefinitions{}, err
			}
		}
		added := !exists
		root := Difference{Path: "/objects/" + key, Label: key, Kind: "object"}
		dependencies := map[string]bool{}
		if choices != nil && len(packaged) > 0 {
			names, _ := current.RecordFields(key)
			for _, field := range names {
				id := current.OptionSource(key, field)
				if _, seen := catalogIssues[id]; seen || packaged[id] == nil || !current.IsFactoryCatalog(id) {
					continue
				}
				catalogIssues[id] = ""
				if sameCatalog(installed[id], packaged[id]) {
					continue
				}
				path := "/catalogs/" + id
				out.Differences = append(out.Differences, Difference{Path: path, Kind: "catalog", Label: installed[id].Name})
				if !choices.Keep(path) {
					if err := current.ValidateCatalogEdit(id, packaged[id]); err != nil {
						return ImportDefinitions{}, err
					}
					changes.Catalogs[id] = packaged[id]
				}
			}
		}
		for _, group := range slices.Sorted(maps.Keys(input)) {
			members, ok := input[group].(map[string]any)
			if group != "fields" && group != "relations" && group != "settings" {
				path := "/objects/" + key
				if metadata.ValidResourceKey(group) {
					path = "/" + group
				}
				return ImportDefinitions{}, &records.FieldError{Object: key, Path: path, Code: "unknown_property"}
			}
			if !ok {
				return ImportDefinitions{}, &records.FieldError{Object: key, Path: "/" + group, Code: "invalid_package_value"}
			}
			prior, _ := local[group].(map[string]any)
			if prior == nil {
				prior = map[string]any{}
				local[group] = prior
			}
			for _, name := range slices.Sorted(maps.Keys(members)) {
				value := members[name]
				if group == "fields" {
					if target := references[fieldCatalogID(value)]; target != "" {
						doc, _ := value.(map[string]any)
						property(property(doc, "settings"), "optionSource")["catalogId"] = target
					}
				}
				path := "/" + group + "/" + name
				if choices != nil && exists && !keep[key] {
					old, found := prior[name]
					if found && (reflect.DeepEqual(old, value) || group == "fields" && sameGeneratedField(current, key, name, old, value)) {
						if group != "relations" && group != "fields" {
							continue
						}
					} else {
						kind := "setting"
						if group == "fields" {
							kind = "field"
						}
						item := Difference{Path: root.Path + path, Label: name, Kind: kind}
						merged, different := mergeDifference(&item, choices, old, found, value)
						if !different {
							continue
						}
						value = merged
						root.Children = append(root.Children, item)
						if found && reflect.DeepEqual(old, value) || !found && choices.Keep(item.Path) {
							continue
						}
						if found && group == "fields" && !compatibleMember(group, old, value) {
							out.Conflicts = append(out.Conflicts, Conflict{key, path, "incompatible_definition"})
							continue
						}
						prior[name] = value
						added = true
					}
				}
				if group == "fields" {
					if old, exists := prior[name]; exists && (keep[key] && compatibleMember(group, old, value) || sameGeneratedField(current, key, name, old, value)) {
						continue
					}
					if id := fieldCatalogID(value); id != "" {
						if installed == nil {
							installed = current.Definitions().OptionCatalogs
						}
						// Compare a shared list once, then report every affected field.
						code, checked := catalogIssues[id]
						if !checked {
							code, err = changes.includeCatalog(id, installed, packaged)
							if err != nil {
								return ImportDefinitions{}, err
							}
							if choices != nil && code == "different_definition" {
								path := "/catalogs/" + id
								out.Differences = append(out.Differences, Difference{Path: path, Kind: "catalog", Label: installed[id].Name})
								if !choices.Keep(path) {
									if err = current.ValidateCatalogEdit(id, packaged[id]); err != nil {
										return ImportDefinitions{}, err
									}
									changes.Catalogs[id] = packaged[id]
								}
								code = ""
							}
							catalogIssues[id] = code
						}
						if code != "" {
							out.Conflicts = append(out.Conflicts, Conflict{key, path + "/settings/optionSource/catalogId", code})
						}
					}
				}
				if group == "relations" {
					rel, ok := value.(map[string]any)
					if !ok {
						return ImportDefinitions{}, &records.FieldError{Object: key, Path: "/relations", Code: "invalid_package_value"}
					}
					targets, _ := rel["targets"].([]any)
					for _, target := range targets {
						to, _ := target.(string)
						if !metadata.ValidObjectKey(to) {
							return ImportDefinitions{}, &records.FieldError{Object: key, Path: "/relations", Code: "invalid_package_value"}
						}
						if to == key || dependencies[to] {
							continue
						}
						dependencies[to] = true
						if _, found := current.ObjectACL(to); !found && objects[to] == nil {
							out.Conflicts = append(out.Conflicts, Conflict{key, path, "missing_object"})
						}
					}
				}
				if old, found := prior[name]; found {
					if !reflect.DeepEqual(old, value) {
						if !compatibleMember(group, old, value) {
							out.Conflicts = append(out.Conflicts, Conflict{key, path, "incompatible_definition"})
						} else if !keep[key] {
							out.Conflicts = append(out.Conflicts, Conflict{key, path, "different_definition"})
						}
					}
					continue
				}
				if exists {
					// New object-level settings can change existing rows and indexes.
					// Definitions for new fields are safe to send to the usual publisher.
					_, _, known := current.RecordField(key, name)
					if group == "settings" && keep[key] {
						continue
					}
					if group == "settings" || known {
						out.Conflicts = append(out.Conflicts, Conflict{key, path, "different_definition"})
						continue
					}
				}
				prior[name] = value
				added = true
			}
		}
		if len(root.Children) > 0 {
			out.Differences = append(out.Differences, root)
		}
		if len(dependencies) > 0 {
			out.Dependencies[key] = slices.Sorted(maps.Keys(dependencies))
		}
		if added {
			for _, change := range retired {
				if _, _, exists := current.RecordField(key, change.Field); !exists {
					out.CreationChanges = append(out.CreationChanges, change)
				}
			}
			raw, err := json.Marshal(local)
			if err != nil {
				return ImportDefinitions{}, err
			}
			changes.Objects[key] = raw
		}
	}
	return changes, nil
}

// On retry the original field may still contain inline options. Accept it
// only if the generated UUID, the whole option list and every setting match.
func sameGeneratedField(c *metadata.Catalog, object, field string, previous, incoming any) bool {
	id := c.OptionSource(object, field)
	if id == "" || id != metadata.FieldCatalogID(object, field) || c.IsFactoryCatalog(id) {
		return false
	}
	candidate, err := jsonutil.ParseObject(entityJSON(incoming))
	if err != nil {
		return false
	}
	settings := property(candidate, "settings")
	if settings == nil {
		if _, present := candidate["settings"]; present {
			return false
		}
		settings = map[string]any{}
		candidate["settings"] = settings
	}
	if source, present := settings["optionSource"]; present && !reflect.DeepEqual(source, map[string]any{"kind": "local"}) {
		return false
	}
	choices, defined := settings["options"]
	if !defined {
		choices = []any{}
	}
	f, _, ok := c.RecordField(object, field)
	if !ok {
		return false
	}
	installed, err := jsonutil.ParseValue(f.Settings["options"])
	if err != nil || !reflect.DeepEqual(installed, choices) {
		return false
	}
	delete(settings, "options")
	settings["optionSource"] = map[string]any{"kind": "catalog", "catalogId": id}
	prior, err := jsonutil.ParseObject(entityJSON(previous))
	return err == nil && reflect.DeepEqual(prior, candidate)
}

func (d ImportDefinitions) includeCatalog(id string, installed map[string]metadata.OptionCatalog, packaged map[string]json.RawMessage) (string, error) {
	catalog, exists := installed[id]
	raw, included := packaged[id]
	switch {
	case !metadata.ValidCatalogID(id) || included && len(raw) == 0:
		return "", records.ErrInvalid
	case !exists && !included:
		return "missing_option_catalog", nil
	case exists && included && !sameCatalog(catalog, raw):
		return "different_definition", nil
	case !exists:
		d.Catalogs[id] = raw
	}
	return "", nil
}

// Object member order and whitespace are irrelevant. Option order is part
// of the published definition and must survive a round trip.
func sameCatalog(current metadata.OptionCatalog, raw json.RawMessage) bool {
	local, err := jsonutil.ParseObject(entityJSON(current))
	if err != nil {
		return false
	}
	incoming, err := jsonutil.ParseObject(raw)
	// Publishing omits empty translation maps. Preserve every actual name
	// and compare all other properties, including option order, verbatim.
	if names, ok := incoming["names"].(map[string]any); ok && len(names) == 0 {
		delete(incoming, "names")
	}
	return err == nil && reflect.DeepEqual(local, incoming)
}

func fieldCatalogID(field any) string {
	f, _ := field.(map[string]any)
	settings, _ := f["settings"].(map[string]any)
	source, _ := settings["optionSource"].(map[string]any)
	if source["kind"] != "catalog" {
		return ""
	}
	id, _ := source["catalogId"].(string)
	return id
}

func compatibleMember(group string, old, next any) bool {
	switch group {
	case "settings":
		return true
	case "fields":
		a, _ := old.(map[string]any)
		b, _ := next.(map[string]any)
		typ, _ := a["type"].(string)
		return typ != "" && b["type"] == typ
	}
	// Relationship direction, ownership and targets must match in full.
	return false
}

// A partial document carries only the authored members being transferred.
// Missing settings never erase unrelated local values.
func mergeDifference(node *Difference, choices Choices, local any, exists bool, incoming any) (any, bool) {
	before, both := local.(map[string]any)
	after, ok := incoming.(map[string]any)
	if both && ok {
		result := maps.Clone(before)
		for _, key := range slices.Sorted(maps.Keys(after)) {
			old, found := before[key]
			child := Difference{Path: node.Path + "/" + key, Label: key, Kind: "setting"}
			value, different := mergeDifference(&child, choices, old, found, after[key])
			if !different {
				continue
			}
			if found || !choices.Keep(child.Path) {
				result[key] = value
			}
			node.Children = append(node.Children, child)
		}
		return result, len(node.Children) != 0
	}
	if exists && reflect.DeepEqual(local, incoming) {
		return local, false
	}
	if choices.Keep(node.Path) {
		return local, true
	}
	return incoming, true
}

// A stable catalog key can identify the destination list even when the two
// installations allocated different UUIDs. Conflicting identities are never
// resolved by display name or by order of appearance.
func alignCatalogs(installed map[string]metadata.OptionCatalog, packed map[string]json.RawMessage) (map[string]json.RawMessage, map[string]string, error) {
	keys := map[string]string{}
	for id, list := range installed {
		if list.Key != "" {
			keys[list.Key] = id
		}
	}
	out := map[string]json.RawMessage{}
	refs := map[string]string{}
	for _, id := range slices.Sorted(maps.Keys(packed)) {
		raw := packed[id]
		var list metadata.OptionCatalog
		if json.Unmarshal(raw, &list) != nil {
			return nil, nil, records.ErrInvalid
		}
		identity := id
		if local, ok := installed[id]; ok && local.Key != list.Key && local.Key != "" {
			return nil, nil, &records.FieldError{Path: "/catalogs/" + id + "/key", Code: "incompatible_mapping"}
		}
		if stable := keys[list.Key]; stable != "" && stable != id {
			if _, used := installed[id]; used {
				return nil, nil, &records.FieldError{Path: "/catalogs/" + id, Code: "incompatible_mapping"}
			}
			identity = stable
			refs[id] = stable
		}
		if _, ambiguous := out[identity]; ambiguous {
			return nil, nil, &records.FieldError{Path: "/catalogs/" + id, Code: "incompatible_mapping"}
		}
		out[identity] = raw
	}
	return out, refs, nil
}
