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
	"archived":       {Kind: "boolean"},
	"optionCatalogs": {Kind: "optionCatalogs"},
	"indexes":        {Kind: "indexes"},
	"pipeline":       {Kind: "pipeline"},
	"label":          {Kind: "text"},
	"description":    {Kind: "text"},
	"titleField":     {Kind: "text"},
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

// Install the ordinary title field during compilation so authoring, direct file
// publication and restart see the same definition. A compatible name field
// defaults to required, but callers can explicitly opt out before publication.
func installTitle(o *Object, types map[string]FieldType) {
	if _, available := types["short_text"]; !available {
		return
	}
	if o.Fields == nil {
		o.Fields = map[string]Field{}
	}
	f, exists := o.Fields["name"]
	if !exists {
		f = Field{Type: "short_text"}
	}
	if f.Type == "short_text" && canTitleObject(f, types) && types["short_text"].Settings["required"].Kind == "boolean" {
		if _, explicit := f.Settings["required"]; !explicit {
			if f.Settings == nil {
				f.Settings = map[string]json.RawMessage{}
			}
			f.Settings["required"] = json.RawMessage("true")
		}
	}
	o.Fields["name"] = f
	if _, chosen := o.Settings["titleField"]; chosen || !canTitleObject(f, types) {
		return
	}
	if o.Settings == nil {
		o.Settings = map[string]json.RawMessage{}
	}
	o.Settings["titleField"] = json.RawMessage(`"name"`)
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
		return AtSourcePath("/settings/titleField", InvalidSetting("invalid_title_field", nil,
			fmt.Errorf("%w: titleField %q must name an active scalar text field of the object", ambiguousSource, key)))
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
		desc := SettingDescription{SettingDefinition: decl}
		if s, err := declaredSettingShape(decl); err == nil {
			shape := s.clone()
			if name == "indexes" {
				var choices []string
				for _, key := range slices.Sorted(maps.Keys(o.Fields)) {
					if uniqueMemberColumns(o, c.definitions.FieldTypes, key) > 0 && c.FieldAccess(object, key).Visible && c.FieldSetting(object, key, "/key").Visible {
						choices = append(choices, key)
					}
				}
				single, group := shape.Properties["fields"].Items.Properties, shape.Properties["groups"].Items.Properties
				field := single["field"]
				field.Choices = choices
				single["field"] = field
				group["fields"].Items.Choices = slices.Clone(choices)
			}
			desc.Shape = &shape
		}
		out[name] = desc
	}
	return out, true
}
