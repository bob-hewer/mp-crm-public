package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
)

// Common object settings are available before the first field exists. Other
// factory-defined settings retain their own values and manager protections.
var baseObjectSettings = map[string]SettingDefinition{
	"label":       {Kind: "text"},
	"description": {Kind: "text"},
	"titleField":  {Kind: "text"},
}

// An object title uses a live scalar text field from that same object. The
// legacy object definition supports these four text or contact types. A
// credential, collection or derived attribute must never supply a title.
func canTitleObject(f Field, types map[string]FieldType) bool {
	switch f.Type {
	case "short_text", "long_text", "email", "phone":
	default:
		return false
	}
	ft := types[f.Type]
	if f.IsCredential() || string(f.Settings["archived"]) == "true" || string(f.Settings["deleted"]) == "true" || ft.Collection || ft.Relation != "" || len(ft.Attributes) != 1 {
		return false
	}
	a := ft.Attributes[0]
	return a.Kind == "text" && a.Storage == "column" && a.Suffix == ""
}

func validateObjectTitle(o Object, types map[string]FieldType) error {
	raw, ok := o.Settings["titleField"]
	if !ok {
		return nil
	}
	var key string
	if err := json.Unmarshal(raw, &key); err != nil {
		return err
	}
	f, found := o.Fields[key]
	if !found || !canTitleObject(f, types) {
		return fmt.Errorf("titleField %q must name an active scalar text field of the object", key)
	}
	return nil
}

// AvailableObjectSettings describes the basic properties visible through the
// manager, even when unset. Title candidates are limited to listed field keys.
func (c *Catalog) AvailableObjectSettings(object string) (map[string]SettingDescription, bool) {
	o, ok := c.definitions.Objects[object]
	if !ok || !c.ObjectAccess(object).Visible {
		return nil, false
	}
	out := map[string]SettingDescription{}
	for name, decl := range baseObjectSettings {
		if !c.ObjectSetting(object, "/settings/"+name).Visible {
			continue
		}
		if name == "titleField" {
			policy := c.definitions.Protection["objects/"+object]
			for _, key := range slices.Sorted(maps.Keys(o.Fields)) {
				f := o.Fields[key]
				if canTitleObject(f, c.definitions.FieldTypes) && c.FieldAccess(object, key).Visible && fieldKeyVisible(policy.Fields[key], c.definitions.Protection["field-types/"+f.Type]) {
					decl.Choices = append(decl.Choices, key)
				}
			}
		}
		out[name] = SettingDescription{SettingDefinition: decl}
	}
	return out, true
}
