package metadata

import (
	"encoding/json"
	"fmt"
	"slices"
)

// Each field is an independent match, so this bounds the number of alternative
// comparisons in a candidate search, regardless of the object's width.
const MaxDuplicateFields = 8

// DuplicateFields returns the effective logical keys in authored order. Their
// availability to a particular reader is checked by the record repository.
func (c *Catalog) DuplicateFields(object string) []string {
	return slices.Clone(c.duplicateFields[object])
}

func canMatchDuplicate(o Object, types map[string]FieldType, key string) bool {
	return uniqueMemberColumns(o, types, key) > 0 && string(o.Fields[key].Settings["systemManaged"]) != "true"
}

func compileDuplicateFields(o Object, types map[string]FieldType) ([]string, error) {
	var fields []string
	raw, explicit := o.Settings["duplicateFields"]
	if !explicit {
		// Do not write inferred choices into the definition. Adding or removing a
		// contact field must affect the defaults until a list (even []) is saved.
		for key, f := range o.Fields {
			if (f.Type == "email" || f.Type == "phone") && canMatchDuplicate(o, types, key) {
				fields = append(fields, key)
			}
		}
		slices.Sort(fields)
		return fields[:min(len(fields), MaxDuplicateFields)], nil
	}
	// The structured setting has already checked the shape and the length.
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, AtSourcePath("/settings/duplicateFields", err)
	}
	for i, key := range fields {
		if !canMatchDuplicate(o, types, key) || slices.Contains(fields[:i], key) {
			return nil, AtSourcePath(fmt.Sprintf("/settings/duplicateFields/%d", i), InvalidSetting("invalid_duplicate_field", nil,
				fmt.Errorf("%w: expected a distinct active scalar or owning to-one field", ambiguousSource)))
		}
	}
	return fields, nil
}
