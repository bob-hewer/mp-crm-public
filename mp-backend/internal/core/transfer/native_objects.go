package transfer

import (
	"encoding/json"
	"maps"
	"reflect"
	"slices"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

func sourceObject(files map[string][]byte, key string) (map[string]any, error) {
	file := "definition/objects/" + key + ".json"
	doc, _, _, err := metadata.DecodeSourceFile(file, files[file])
	if err != nil {
		return nil, records.ErrUnavailable
	}
	stripLocalGroupIDs(doc)
	return doc, nil
}

// Group identifiers are local to the destination object. The manager
// preserves IDs by member set when editing and allocates new ones on create.
func stripLocalGroupIDs(doc map[string]any) {
	settings, _ := doc["settings"].(map[string]any)
	indexes, _ := settings["indexes"].(map[string]any)
	groups, _ := indexes["groups"].([]any)
	for _, entry := range groups {
		group, _ := entry.(map[string]any)
		delete(group, "id")
	}
}

// Reconcile authored members by technical key. An absent member never removes
// local configuration, even when the input is a partial object document.
func (out *NativeReview) mergeObjects(current *metadata.Catalog, objects map[string]json.RawMessage, keepExisting []string) (map[string]json.RawMessage, error) {
	changes := map[string]json.RawMessage{}
	keep := map[string]bool{}
	for _, key := range keepExisting {
		if objects[key] == nil || keep[key] || !current.InstanceObject(key) {
			return nil, records.ErrInvalid
		}
		keep[key] = true
	}
	files := current.SourceFiles()
	for _, key := range slices.Sorted(maps.Keys(objects)) {
		if !metadata.ValidObjectKey(key) {
			return nil, records.ErrInvalid
		}
		_, exists := current.ObjectACL(key)
		if exists && (!current.InstanceObject(key) || !current.ObjectAccess(key).Open) {
			return nil, metadata.ErrChangeForbidden
		}
		input, err := jsonutil.ParseObject(objects[key])
		if err != nil {
			return nil, records.ErrInvalid
		}
		stripLocalGroupIDs(input)
		local := map[string]any{}
		if exists {
			local, err = sourceObject(files, key)
			if err != nil {
				return nil, err
			}
		}
		added := !exists
		dependencies := map[string]bool{}
		for _, group := range slices.Sorted(maps.Keys(input)) {
			members, ok := input[group].(map[string]any)
			if !ok || (group != "fields" && group != "relations" && group != "settings") {
				return nil, records.ErrInvalid
			}
			prior, _ := local[group].(map[string]any)
			if prior == nil {
				prior = map[string]any{}
				local[group] = prior
			}
			for _, name := range slices.Sorted(maps.Keys(members)) {
				value := members[name]
				path := "/" + group + "/" + name
				if group == "relations" {
					rel, ok := value.(map[string]any)
					if !ok {
						return nil, records.ErrInvalid
					}
					targets, _ := rel["targets"].([]any)
					for _, target := range targets {
						to, _ := target.(string)
						if !metadata.ValidObjectKey(to) {
							return nil, records.ErrInvalid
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
					if !reflect.DeepEqual(old, value) && !(keep[key] && compatibleMember(group, old, value)) {
						out.Conflicts = append(out.Conflicts, Conflict{key, path, "different_definition"})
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
		if len(dependencies) > 0 {
			out.Dependencies[key] = slices.Sorted(maps.Keys(dependencies))
		}
		if added {
			raw, err := json.Marshal(local)
			if err != nil {
				return nil, err
			}
			changes[key] = raw
		}
	}
	return changes, nil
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
