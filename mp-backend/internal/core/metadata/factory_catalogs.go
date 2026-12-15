package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
)

// Factory choices are part of the shipped service contract (for example,
// Task.status). Derive their lists from the protected fields after applying
// the normal field policies. Never stage them as editable installation files.
func installFactoryCatalogs(defs *Definitions, factory map[string]document) (map[string]relationKey, error) {
	bindings := map[string]relationKey{}
	used := map[string]bool{}
	for _, list := range defs.OptionCatalogs {
		used[list.Key] = true
	}
	for _, object := range slices.Sorted(maps.Keys(defs.Objects)) {
		shipped, _ := factory["objects/"+object+".json"]["fields"].(document)
		obj := defs.Objects[object]
		for _, field := range slices.Sorted(maps.Keys(shipped)) {
			f := obj.Fields[field]
			if (f.Type != "enum" && f.Type != "multi_enum") || f.Settings["optionSource"] != nil {
				continue
			}
			if _, supportsCatalog := defs.FieldTypes[f.Type].Settings["optionSource"]; !supportsCatalog {
				continue
			}
			id, list := NewFieldCatalog(object, field, obj, used)
			if _, duplicate := defs.OptionCatalogs[id]; duplicate {
				return nil, fmt.Errorf("%w: reserved factory catalog %s", ErrChangeForbidden, id)
			}
			if defs.OptionCatalogs == nil {
				defs.OptionCatalogs = map[string]OptionCatalog{}
			}
			defs.OptionCatalogs[id] = list
			bindings[id] = relationKey{object, field}
			if f.Settings == nil {
				f.Settings = map[string]json.RawMessage{}
			}
			delete(f.Settings, "options")
			f.Settings["optionSource"], _ = json.Marshal(map[string]string{"kind": "catalog", "catalogId": id})
			obj.Fields[field] = f
		}
	}
	return bindings, nil
}

func (c *Catalog) IsFactoryCatalog(id string) bool {
	_, found := c.factoryCatalogs[id]
	return found
}
