package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"

	"mpcrm/internal/utils/jsonutil"
)

// Translate old object definitions and accepted receipts on private copies.
// Never combine an authored list with independent legacy instructions.
func upgradeIndexes(o *Object, types map[string]FieldType) (bool, error) {
	legacy := o.Settings["duplicateFields"] != nil || o.Settings["uniqueSets"] != nil
	var unique []string
	for _, key := range slices.Sorted(maps.Keys(o.Fields)) {
		f := o.Fields[key]
		if raw, ok := f.Settings["unique"]; ok {
			legacy = true
			switch string(raw) {
			case "true":
				unique = append(unique, key)
			case "false":
				// Only true contributes an index.
			default:
				return false, AtSourcePath("/fields/"+escapePointer(key)+"/settings/unique", expectedSettingType("boolean", fmt.Errorf("expected a boolean legacy unique flag")))
			}
			delete(f.Settings, "unique")
		}
	}
	if !legacy {
		return false, nil
	}
	if _, exists := o.Settings["indexes"]; exists {
		return false, AtSourcePath("/settings/indexes", InvalidSetting("conflicting_indexes", nil, fmt.Errorf("%w: mixed index formats", ambiguousSource)))
	}
	var duplicates []string
	if raw, ok := o.Settings["duplicateFields"]; ok {
		if err := readLegacyList(raw, "duplicateFields", arrayShape(SettingShape{Kind: "text", MinLength: 1}, 0, MaxDuplicateFields), &duplicates); err != nil {
			return false, err
		}
	} else {
		for _, index := range defaultIndexes(*o, types) {
			duplicates = append(duplicates, index.Field)
		}
	}
	var groups [][]string
	if raw, ok := o.Settings["uniqueSets"]; ok {
		shape := arrayShape(arrayShape(SettingShape{Kind: "text", MinLength: 1}, 2, MaxUniqueFields), 0, MaxUniqueSets)
		if err := readLegacyList(raw, "uniqueSets", shape, &groups); err != nil {
			return false, err
		}
	}
	// Preserve the configured hint order. Unique keys not used for hints follow
	// in deterministic order; a member of both lists is still only one index.
	indexes := make([]FieldIndex, 0, len(duplicates)+len(unique)+len(groups))
	for _, key := range duplicates {
		_, isUnique := slices.BinarySearch(unique, key)
		indexes = append(indexes, FieldIndex{Field: key, Unique: isUnique, Dedup: true})
	}
	for _, key := range unique {
		if !slices.Contains(duplicates, key) {
			indexes = append(indexes, FieldIndex{Field: key, Unique: true})
		}
	}
	for _, fields := range groups {
		indexes = append(indexes, FieldIndex{Fields: fields, Unique: true})
	}
	if o.Settings == nil {
		o.Settings = map[string]json.RawMessage{}
	}
	// A legacy false flag alone must not freeze the automatic contact selection.
	if len(unique) > 0 || o.Settings["duplicateFields"] != nil || len(groups) > 0 {
		raw, err := json.Marshal(indexes)
		if err != nil {
			return false, err
		}
		o.Settings["indexes"] = raw
	}
	delete(o.Settings, "uniqueSets")
	delete(o.Settings, "duplicateFields")
	return true, nil
}

func readLegacyList(raw json.RawMessage, key string, shape SettingShape, out any) error {
	value, err := jsonutil.ParseValue(raw)
	if err == nil {
		err = shape.validate(value)
	}
	if err != nil {
		return prefixSourcePath("/settings/"+key, err)
	}
	return json.Unmarshal(raw, out)
}

// Only installation-owned definitions are rewritten. The publisher journals
// these deltas with the ordinary revision and SQL acceptance checks.
func upgradeIndexSource(o *Object, types map[string]FieldType, delta document) error {
	changed, err := upgradeIndexes(o, types)
	if err != nil || !changed {
		return err
	}
	fields, _ := delta["fields"].(document)
	for _, raw := range fields {
		field, _ := raw.(document)
		settings, _ := field["settings"].(document)
		if _, ok := settings["unique"]; ok {
			delete(settings, "unique")
			if len(settings) == 0 {
				delete(field, "settings")
			}
		}
	}
	settings, _ := delta["settings"].(document)
	delete(settings, "uniqueSets")
	delete(settings, "duplicateFields")
	if raw, ok := o.Settings["indexes"]; ok {
		value, err := jsonutil.ParseValue(raw)
		if err != nil {
			return err
		}
		if settings == nil {
			settings = document{}
			delta["settings"] = settings
		}
		settings["indexes"] = value
	}
	return nil
}

// Previous receipts carry the corresponding manager paths. Combining two old
// grants can never disclose more than the most restrictive one did.
func upgradeIndexProtection(p ManagerProtection) {
	for _, key := range []string{"/settings/duplicateFields", "/settings/uniqueSets"} {
		if prior, ok := p.Settings[key]; ok {
			if next, exists := p.Settings["/settings/indexes"]; exists {
				prior = prior.intersect(next)
			}
			p.Settings["/settings/indexes"] = prior
			delete(p.Settings, key)
		}
	}
}
