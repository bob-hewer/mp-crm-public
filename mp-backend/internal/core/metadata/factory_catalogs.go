package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
)

var priorityCatalogID = FieldCatalogID("Task", "priority")

// Factory choices come from protected fields. Only the shared priority
// catalog accepts installation options while retaining its factory identity.
func installFactoryCatalogs(defs *Definitions, factory map[string]document) (map[string]relationKey, error) {
	bindings := map[string]relationKey{}
	used := map[string]bool{}
	for id, list := range defs.OptionCatalogs {
		if id != priorityCatalogID {
			used[list.Key] = true
		}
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
			if override, duplicate := defs.OptionCatalogs[id]; duplicate {
				if id != priorityCatalogID || !list.sameIdentity(override) {
					return nil, fmt.Errorf("%w: reserved factory catalog %s", ErrChangeForbidden, id)
				}
				list.Options = override.Options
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

func (c *Catalog) readOnlyCatalog(id string) bool {
	return id != priorityCatalogID && c.IsFactoryCatalog(id)
}

func (list OptionCatalog) sameIdentity(other OptionCatalog) bool {
	return list.Name == other.Name && list.Key == other.Key && maps.Equal(list.Names, other.Names)
}

func (list OptionCatalog) HasActiveOption(key string) bool {
	var options []json.RawMessage
	if json.Unmarshal(list.Options, &options) != nil {
		return false
	}
	for _, raw := range options {
		var short string
		if json.Unmarshal(raw, &short) == nil {
			if key == short {
				return true
			}
			continue
		}
		var item struct {
			Key    string
			Active *bool
		}
		if json.Unmarshal(raw, &item) == nil && item.Key == key {
			return item.Active == nil || *item.Active
		}
	}
	return false
}
