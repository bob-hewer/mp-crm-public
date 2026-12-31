package metadata

import (
	"maps"
	"slices"
)

// CreationChange reports retired per-type exclusions without persisting
// another copy of the old policy in the normalized object definition.
type CreationChange struct {
	Object  string   `json:"object"`
	Field   string   `json:"field"`
	Targets []string `json:"targets"`
}

// NormalizeCreationSettings upgrades installation overrides and native packages
// before matching their properties against the current protection paths.
func NormalizeCreationSettings(doc map[string]any) bool {
	changed, _ := UpgradeCreationSettings("", doc)
	return changed
}

func UpgradeCreationSettings(object string, doc map[string]any) (bool, []CreationChange) {
	var changes []CreationChange
	settings, _ := doc["settings"].(document)
	changed := renameCreation(settings, "allowManualCreate", "allowCreateManual")
	fields, _ := doc["fields"].(document)
	relations, _ := doc["relations"].(document)
	for _, key := range slices.Sorted(maps.Keys(fields)) {
		raw := fields[key]
		field, _ := raw.(document)
		props, _ := field["settings"].(document)
		if migrateCreationLock(props) {
			changed = true
		}
		if renameCreation(props, "allowCreate", "allowCreateRelation") {
			changed = true
		}
		// Only retire well-formed historical exclusions. Invalid properties
		// still go through the regular diagnostic path.
		if excluded, ok := props["disabledCreateTargets"].([]any); ok && (field["type"] == "parent" || field["type"] == "parent_many") {
			rel, _ := relations[key].(document)
			targets, _ := rel["targets"].([]any)
			valid := true
			var retired []string
			for _, item := range excluded {
				target, ok := item.(string)
				if !ok || !slices.Contains(targets, any(target)) {
					valid = false
					break
				}
				retired = append(retired, target)
			}
			if valid {
				if object != "" && props["allowCreateRelation"] != false && len(retired) > 0 {
					changes = append(changes, CreationChange{object, key, retired})
				}
				delete(props, "disabledCreateTargets")
				changed = true
			}
		}
	}
	return changed, changes
}

func renameCreation(settings document, old, current string) bool {
	value, ok := settings[old]
	if !ok {
		return false
	}
	if _, explicit := settings[current]; !explicit {
		settings[current] = value
	}
	delete(settings, old)
	return true
}

// PersistedOperand is the record's existence at command entry. A generated
// draft ID and an empty field are both independent of that fact.
const PersistedOperand = "$persisted"

func migrateCreationLock(settings document) bool {
	if settings["editability"] != "read_only_after_create" {
		return false
	}
	rules, valid := settings["rules"].(document)
	if _, set := settings["rules"]; set && !valid {
		return false
	}
	if rules == nil {
		rules = document{}
	}
	condition := document{"field": PersistedOperand, "op": "eq", "value": true}
	if prior, set := rules["editable"]; set {
		list, ok := prior.([]any)
		if !ok || len(list) == 0 {
			return false
		}
		// The old conjunction still restricts creation. Once persisted,
		// the field remains closed regardless of its current value.
		old := list[0]
		if len(list) > 1 {
			old = document{"op": "and", "args": list}
		}
		condition = document{"op": "or", "args": []any{condition, old}}
	}
	rules["editable"] = []any{condition}
	settings["rules"] = rules
	delete(settings, "editability")
	return true
}
