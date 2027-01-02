package metadata

import "encoding/json"

// InitialContact is the editable directory installed before the first publication.
const InitialContact = `{"settings":{"objectType":"contact","label":"Contact","pluralLabel":"Contacts","translations":{"ru":{"label":"Контакт","pluralLabel":"Контакты"}}}}`

type ObjectType string

const (
	BasicObject   ObjectType = "basic"
	ContactObject ObjectType = "contact"
	CatalogObject ObjectType = "catalog"
	SystemObject  ObjectType = "system"
)

// V1 installations stored the standard contact directory in the instance
// layer. An explicit type wins over the legacy key, including Basic.
func (c *Catalog) ObjectType(key string) ObjectType {
	o, ok := c.definitions.Objects[key]
	if !ok {
		return ""
	}
	if (key == "Contact" || key == "Contacts") && o.Settings["objectType"] == nil {
		return ContactObject
	}
	// A standalone compiler has no source-layer map. Never infer factory
	// ownership just because a definition was recompiled from storage.
	if c.installationObjects != nil && !c.InstanceObject(key) {
		return SystemObject
	}
	return o.objectType()
}

func (o Object) objectType() ObjectType {
	kind := BasicObject
	if raw := o.Settings["objectType"]; raw != nil {
		// The settings compiler validates the closed list of user types.
		_ = json.Unmarshal(raw, &kind)
	}
	return kind
}

// Keep the binding when a type is disabled. A field with the same key but
// without this binding belongs to the administrator and cannot be adopted.
type objectTypeField struct {
	kind                              ObjectType
	binding, key, typ, label, russian string
}

var objectTypeFields = [...]objectTypeField{
	{CatalogObject, "catalogCategoryField", "category", "enum", "Category", "Категория"},
}

func (o Object) typeField(key string) bool {
	for _, f := range objectTypeFields {
		if f.key == key && o.Settings[f.binding] != nil {
			return true
		}
	}
	return false
}

func (c *Catalog) applyObjectType(name string, doc document) (bool, error) {
	prior := c.definitions.Objects[name]
	settings, _ := doc["settings"].(document)
	kind, supplied := settings["objectType"]
	if supplied && c.HasRecordObject(name) && !c.ObjectSetting(name, "/settings/objectType").Editable {
		return false, ErrChangeForbidden
	}
	changed := false
	if !supplied && prior.Settings["objectType"] != nil {
		var err error
		settings, err = checkedChildDocument(doc, "settings")
		if err != nil {
			return false, err
		}
		kind = string(c.ObjectType(name))
		settings["objectType"] = kind
		changed = true
	}
	for _, f := range objectTypeFields {
		active := kind == string(f.kind)
		bound := prior.Settings[f.binding] != nil
		if value, ok := settings[f.binding]; ok && (!bound || value != f.key) {
			return false, reservedFieldError(f.key)
		}
		if !bound {
			if !active {
				continue
			}
			if err := c.createStandardField(name, doc, settings, f.key, f.typ, f.label, f.russian); err != nil {
				return false, err
			}
		}
		fields, _ := doc["fields"].(document)
		if field, ok := fields[f.key].(document); ok && field["type"] != f.typ {
			return false, reservedFieldError(f.key)
		}
		values, err := c.retainStandardField(name, f.key, doc, settings)
		if err != nil {
			return false, err
		}
		if !bound && f.typ == "enum" {
			values["allowCustomOptions"] = true
		}
		if values["deleted"] == true || values["hidden"] == true {
			return false, ErrChangeForbidden
		}
		delete(values, "archived")
		if !active {
			values["archived"] = true
		}
		settings[f.binding] = f.key
		changed = true
	}
	return changed, nil
}

// Validate imported definitions too. Package writes do not go through the
// manager's generated-field expansion.
func (o Object) validateTypeFields() error {
	for _, f := range objectTypeFields {
		active := o.objectType() == f.kind
		raw := o.Settings[f.binding]
		if !active && raw == nil {
			continue
		}
		var key string
		field := o.Fields[f.key]
		if o.Settings["objectType"] == nil || json.Unmarshal(raw, &key) != nil || key != f.key || field.Type != f.typ ||
			string(field.Settings["hidden"]) == "true" || string(field.Settings["deleted"]) == "true" ||
			active == field.Inactive() {
			return reservedFieldError(f.key)
		}
	}
	return nil
}
