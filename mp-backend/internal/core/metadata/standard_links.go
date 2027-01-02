package metadata

import (
	"encoding/json"
	"maps"
	"slices"
)

// Unlike ownership fields, these links never participate in record scopes.
// Presence of the switch marks a generated field, even while disabled.
var standardLinks = [...]struct{ key, typ, label, russian string }{
	{"team", "relation_many", "Team", "Команда"},
	{"contact", "parent", "Contact", "Контакт"},
	{"contacts", "parent_many", "Contacts", "Контакты"},
}

func linkSetting(key string) bool {
	switch key {
	case "teamEnabled", "contactEnabled", "contactsEnabled", "contactTargets":
		return true
	}
	return false
}

func (o Object) standardLink(key string) bool {
	for _, f := range standardLinks {
		if f.key == key {
			return o.Settings[key+"Enabled"] != nil
		}
	}
	return false
}

func (c *Catalog) PairedContacts(object string) bool {
	settings := c.definitions.Objects[object].Settings
	return string(settings["contactEnabled"]) == "true" && string(settings["contactsEnabled"]) == "true"
}

func (c *Catalog) applyStandardLinks(name string, doc document) (bool, error) {
	prior, exists := c.definitions.Objects[name]
	settings, _ := doc["settings"].(document)
	changed := false
	for _, f := range standardLinks {
		setting := f.key + "Enabled"
		_, supplied := settings[setting]
		bound := prior.Settings[setting] != nil
		if !supplied && !bound {
			continue
		}
		if exists && !c.ObjectSetting(name, "/settings/"+setting).Editable {
			return false, ErrChangeForbidden
		}
		var err error
		settings, err = checkedChildDocument(doc, "settings")
		if err != nil {
			return false, err
		}
		changed = true
		if !supplied {
			settings[setting] = string(prior.Settings[setting]) == "true"
		}
		enabled, ok := settings[setting].(bool)
		if !ok {
			return false, ErrInvalidChange
		}
		if !bound {
			if !enabled {
				delete(settings, setting)
				continue
			}
			if err := c.createStandardField(name, doc, settings, f.key, f.typ, f.label, f.russian); err != nil {
				return false, err
			}
		}
		if bound {
			relations, _ := doc["relations"].(document)
			if raw, provided := relations[f.key]; provided && !sameLink(raw, prior.Relations[f.key]) {
				return false, reservedFieldError(f.key)
			}
		}
		values, err := c.retainStandardField(name, f.key, doc, settings)
		if err != nil {
			return false, err
		}
		// A parent may already have inverse collections. Keep storage active
		// on both sides while the field is absent from the record projection.
		delete(values, "hidden")
		if !enabled {
			values["hidden"] = true
		}
		relations, err := checkedChildDocument(doc, "relations")
		if err != nil {
			return false, err
		}
		targets := any([]string{"User"})
		if f.key != "team" {
			if _, ok := settings["contactTargets"]; !ok {
				settings["contactTargets"] = prior.Settings["contactTargets"]
			}
			targets = settings["contactTargets"]
		}
		relations[f.key] = document{"targets": targets}
	}
	return changed, nil
}

// A complete editor document may echo the previous targets in source
// order. Only contactTargets can change them.
func sameLink(raw any, prior Relation) bool {
	doc, ok := raw.(document)
	if !ok || len(doc) != 1 {
		return false
	}
	items, ok := doc["targets"].([]any)
	if !ok || len(items) != len(prior.Targets) {
		return false
	}
	targets := make([]string, len(items))
	for i, value := range items {
		targets[i], _ = value.(string)
	}
	slices.Sort(targets)
	return slices.Equal(targets, prior.Targets)
}

// Validate the final source graph after resolving factory and installation
// identities. Imports bypass the manager's generated-field expansion.
func (c *Catalog) validateStandardLinks() error {
	for _, name := range slices.Sorted(maps.Keys(c.definitions.Objects)) {
		o := c.definitions.Objects[name]
		var targets []string
		if raw := o.Settings["contactTargets"]; raw != nil {
			if !c.InstanceObject(name) || json.Unmarshal(raw, &targets) != nil {
				return AtObjectSource(name, ErrInvalidChange)
			}
			for _, target := range targets {
				if c.ObjectType(target) != ContactObject || !c.canAuthorTarget(target) {
					return AtObjectSource(name, AtSourcePath("/settings/contactTargets", InvalidSetting("invalid_relation_target", nil, ErrInvalidChange)))
				}
			}
			slices.Sort(targets)
		}
		for _, f := range standardLinks {
			if !o.standardLink(f.key) {
				continue
			}
			field, rel := o.Fields[f.key], o.Relations[f.key]
			enabled := string(o.Settings[f.key+"Enabled"]) == "true"
			hidden := string(field.Settings["hidden"]) == "true"
			want := targets
			if f.key == "team" {
				want = []string{"User"}
			}
			if !c.InstanceObject(name) || field.Type != f.typ || field.Inactive() || enabled == hidden || rel.CascadeDelete || rel.InverseOf != "" || !slices.Equal(rel.Targets, want) {
				return AtObjectSource(name, reservedFieldError(f.key))
			}
		}
	}
	return nil
}
