package metadata

import (
	"bytes"
	"encoding/json"
	"maps"
	"reflect"
	"slices"
)

// ChangedSettings checks the effective change, including omissions in whole
// object replacements. A translation-only save must preserve every other setting.
func (c *Catalog) ChangedSettings(prior *Catalog) []string {
	a, b := prior.definitions, c.definitions
	objects, translations := len(a.Objects) != len(b.Objects), !reflect.DeepEqual(a.Messages, b.Messages)
	for key, after := range b.Objects {
		before, exists := a.Objects[key]
		if changedTranslations(before, after) {
			translations = true
		}
		if !exists || !reflect.DeepEqual(before.Fields, after.Fields) || !reflect.DeepEqual(before.Relations, after.Relations) {
			objects = true
			continue
		}
		before.Settings = maps.Clone(before.Settings)
		after.Settings = maps.Clone(after.Settings)
		delete(before.Settings, "translations")
		delete(after.Settings, "translations")
		if !maps.EqualFunc(before.Settings, after.Settings, func(a, b json.RawMessage) bool { return bytes.Equal(a, b) }) {
			objects = true
		}
	}
	var resources []string
	if objects {
		resources = append(resources, "metadata")
	}
	if translations {
		resources = append(resources, "localization")
	}
	// Object creation can generate a new list for an enum field. Changing
	// shared options or managing a standalone list needs its own permission.
	catalogs := !objects && len(a.OptionCatalogs) != len(b.OptionCatalogs)
	for id, list := range a.OptionCatalogs {
		if !reflect.DeepEqual(list, b.OptionCatalogs[id]) {
			catalogs = true
			break
		}
	}
	if catalogs {
		resources = append(resources, "catalogs")
	}
	return resources
}

// The calendar and task switches add translated captions to the source.
// Compare the complete documents, including hidden captions. Exempt only
// standard labels of newly generated fields, never edits to existing ones.
func changedTranslations(before, after Object) bool {
	old, next := before.Settings["translations"], after.Settings["translations"]
	if bytes.Equal(old, next) {
		return false
	}
	expected := map[string]Translation{}
	var actual map[string]Translation
	if len(old) > 0 && json.Unmarshal(old, &expected) != nil || json.Unmarshal(next, &actual) != nil {
		return true
	}
	schedule := after.schedule()
	for _, binding := range schedule.bindings() {
		if _, exists := before.Fields[binding.key]; exists || *binding.field != binding.key {
			continue
		}
		labels := expected["ru"]
		if labels.Fields == nil {
			labels.Fields = map[string]string{}
		}
		labels.Fields[binding.key] = binding.russian
		expected["ru"] = labels
	}
	return !reflect.DeepEqual(expected, actual)
}

// RestrictSections limits a delegated manager response to the requested
// section and the references the editor is allowed to display.
func (v *ManagerView) RestrictSections(resource string, catalogs, translations bool) {
	v.RestrictAdminSettings()
	if !translations {
		v.MessageOverrides = nil
	}
	if resource != "metadata" {
		v.FieldTypes = []ManagerTypeView{}
		v.RelationTargets = []string{}
	}
	if resource == "catalogs" {
		v.Objects = []ManagerObjectView{}
		return
	}
	if !catalogs {
		v.OptionCatalogs = nil
	}
	hidden := func(p ManagerProperty) bool {
		if !translations && p.Path == "/settings/translations" {
			return true
		}
		switch p.Path {
		case "/settings/label", "/settings/pluralLabel", "/settings/archived", "/settings/deleted", "/settings/translations":
			return false
		}
		return resource == "localization"
	}
	for i := range v.Objects {
		o := &v.Objects[i]
		o.Properties = slices.DeleteFunc(o.Properties, hidden)
		if resource == "localization" {
			o.AddFields, o.AddRelations = false, false
			for j, f := range o.Fields {
				o.Fields[j] = ManagerFieldView{Key: f.Key, Open: f.Open, Properties: slices.DeleteFunc(f.Properties, hidden)}
			}
		}
	}
}

func (c *Catalog) visibleTranslations(object string, raw json.RawMessage) bool {
	if raw == nil {
		return true
	}
	var messages map[string]Translation
	if json.Unmarshal(raw, &messages) != nil || !c.ObjectSetting(object, "/settings/label").Visible || !c.ObjectSetting(object, "/settings/pluralLabel").Visible {
		return false
	}
	for _, text := range messages {
		for field := range text.Fields {
			if !c.translatable(object, field) {
				return false
			}
		}
	}
	return true
}

// TranslationDocument merges a narrow edit into the server's complete
// installation document without exporting its source to a delegated editor.
func (c *Catalog) TranslationDocument(key string, messages map[string]any) (json.RawMessage, error) {
	if !c.InstanceObject(key) || !c.ObjectSetting(key, "/settings/translations").Editable {
		return nil, ErrChangeForbidden
	}
	raw, err := json.Marshal(messages)
	if err != nil {
		return nil, ErrInvalidChange
	}
	if !c.visibleTranslations(key, c.definitions.Objects[key].Settings["translations"]) || !c.visibleTranslations(key, raw) {
		return nil, ErrChangeForbidden
	}
	path := "definition/objects/" + key + ".json"
	doc, _, _, err := DecodeSourceFile(path, c.sourceFiles[path])
	if err != nil {
		return nil, err
	}
	settings, _ := doc["settings"].(map[string]any)
	if len(messages) == 0 {
		delete(settings, "translations")
	} else {
		if settings == nil {
			settings = map[string]any{}
			doc["settings"] = settings
		}
		settings["translations"] = messages
	}
	return json.Marshal(doc)
}
