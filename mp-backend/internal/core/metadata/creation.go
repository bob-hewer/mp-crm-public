package metadata

import "slices"

// NormalizeCreationSettings upgrades installation overrides and native packages
// before matching their properties against the current protection paths.
func NormalizeCreationSettings(doc map[string]any) bool {
	settings, _ := doc["settings"].(document)
	changed := renameCreation(settings, "allowManualCreate", "allowCreateManual")
	fields, _ := doc["fields"].(document)
	relations, _ := doc["relations"].(document)
	for key, raw := range fields {
		field, _ := raw.(document)
		props, _ := field["settings"].(document)
		if renameCreation(props, "allowCreate", "allowCreateRelation") {
			changed = true
		}
		// Only retire well-formed historical exclusions. Invalid properties
		// still go through the regular diagnostic path.
		if excluded, ok := props["disabledCreateTargets"].([]any); ok && (field["type"] == "parent" || field["type"] == "parent_many") {
			rel, _ := relations[key].(document)
			targets, _ := rel["targets"].([]any)
			valid := true
			for _, item := range excluded {
				target, ok := item.(string)
				if !ok || !slices.Contains(targets, any(target)) {
					valid = false
					break
				}
			}
			if valid {
				delete(props, "disabledCreateTargets")
				changed = true
			}
		}
	}
	return changed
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
