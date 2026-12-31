package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
)

var priorityCatalogID = FieldCatalogID("Task", "priority")

// The field policy controls option edits independently of field editing.
// A previously valid override stays dormant when the factory closes it.
func installFactoryCatalogs(defs *Definitions, factory map[string]document) (map[string]relationKey, error) {
	bindings := map[string]relationKey{}
	used := map[string]bool{}
	reserved := map[string]bool{}
	for object := range defs.Objects {
		shipped, _ := factory["objects/"+object+".json"]["fields"].(document)
		for field := range shipped {
			f := defs.Objects[object].Fields[field]
			if (f.Type == "enum" || f.Type == "multi_enum") && f.Settings["optionSource"] == nil {
				reserved[FieldCatalogID(object, field)] = true
			}
		}
	}
	for id, list := range defs.OptionCatalogs {
		if !reserved[id] {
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
				if !list.sameIdentity(override) {
					return nil, fmt.Errorf("%w: reserved factory catalog %s", ErrChangeForbidden, id)
				}
				if defs.Protection["objects/"+object].Fields[field].CatalogEditable {
					list.Options = override.Options
				}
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

func (c *Catalog) FactoryCatalogEditable(id string) bool {
	return c.IsFactoryCatalog(id) && !c.readOnlyCatalog(id)
}

func (c *Catalog) readOnlyCatalog(id string) bool {
	owner, ok := c.factoryCatalogs[id]
	return ok && !c.definitions.Protection["objects/"+owner.object].Fields[owner.field].CatalogEditable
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
