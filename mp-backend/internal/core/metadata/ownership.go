package metadata

import (
	"encoding/json"
	"maps"
	"slices"
)

type ownershipRelation struct {
	setting, key, target, fieldType, label, russian string
}

var ownershipRelations = [...]ownershipRelation{
	{"assigneeEnabled", "assignee", "User", "relation", "Assignee", "Ответственный"},
	{"groupEnabled", "group", "Group", "relation_many", "Group", "Группа"},
}

func reservedOwnershipKey(key string) bool {
	switch key {
	case "assignee", "assigneeId", "assigneeName", "group", "groupId", "groupName", "groupIds", "groupNames":
		return true
	}
	return false
}

func reservedFieldError(key string) error {
	return AtSourcePath(SourcePointer("fields", key), InvalidSetting("reserved_name", nil, ErrInvalidChange))
}

func (r ownershipRelation) field(p ObjectACL) string {
	if r.target == "User" {
		return p.AssigneeField()
	}
	return p.GroupField
}

// Explicit bindings from earlier installations take precedence over the
// standard keys. A relation to the same target alone is never a binding.
func (c *Catalog) bindOwnership(object string, p ObjectACL) ObjectACL {
	o := c.definitions.Objects[object]
	if o.Settings["assigneeEnabled"] != nil && p.AssigneeField() == "" {
		p.OwnerField = "assignee"
	}
	if o.Settings["groupEnabled"] != nil && p.GroupField == "" {
		p.GroupField = "group"
	}
	return p
}

// Keep the configured headers and every grant intact. Only record decisions
// and their authorization fingerprint use the currently active predicates.
func (c *Catalog) activeOwnership(object string, p ObjectACL) ObjectACL {
	settings := c.definitions.Objects[object].Settings
	if string(settings["assigneeEnabled"]) == "false" {
		p.OwnerField = "createdBy"
	}
	if string(settings["groupEnabled"]) == "false" {
		p.GroupField = ""
	}
	return p
}

func checkedChildDocument(parent document, key string) (document, error) {
	if _, exists := parent[key]; !exists {
		parent[key] = document{}
	}
	child, ok := parent[key].(document)
	if !ok {
		return nil, ErrInvalidChange
	}
	return child, nil
}

func (r ownershipRelation) create(doc, settings document) error {
	fields, err := checkedChildDocument(doc, "fields")
	if err != nil {
		return err
	}
	relations, err := checkedChildDocument(doc, "relations")
	if err != nil {
		return err
	}
	if _, supplied := relations[r.key]; supplied {
		return reservedFieldError(r.key)
	}
	fields[r.key] = document{"type": r.fieldType, "settings": document{"label": r.label}}
	relations[r.key] = document{"targets": []string{r.target}}
	labels := settings
	for _, key := range []string{"translations", "ru", "fields"} {
		labels, err = checkedChildDocument(labels, key)
		if err != nil {
			return err
		}
	}
	labels[r.key] = r.russian
	return nil
}

// A follow-up autosave can run before the client receives the generated
// fields. Keep their accepted definitions, including any customized labels.
func (c *Catalog) retainRelationField(object, field string, doc, settings document) (document, error) {
	fields, err := checkedChildDocument(doc, "fields")
	if err != nil {
		return nil, err
	}
	relations, err := checkedChildDocument(doc, "relations")
	if err != nil {
		return nil, err
	}
	prior := c.definitions.Objects[object]
	if _, ok := fields[field]; !ok {
		raw, err := json.Marshal(prior.Fields[field])
		if err != nil {
			return nil, err
		}
		body, err := parseSourceDocument(raw)
		if err != nil {
			return nil, err
		}
		fields[field] = body
		for locale, text := range c.Translations(object) {
			label, ok := text.Fields[field]
			if !ok {
				continue
			}
			labels := settings
			for _, key := range []string{"translations", locale, "fields"} {
				labels, err = checkedChildDocument(labels, key)
				if err != nil {
					return nil, err
				}
			}
			if _, provided := labels[field]; !provided {
				labels[field] = label
			}
		}
	}
	if _, ok := relations[field]; !ok {
		relations[field] = prior.Relations[field]
	}
	body, ok := fields[field].(document)
	if !ok {
		return nil, ErrInvalidChange
	}
	return checkedChildDocument(body, "settings")
}

func (c *Catalog) applyOwnershipSwitch(name string, doc document, r ownershipRelation, hasValues func(object, field string) (bool, error)) (bool, error) {
	prior, exists := c.definitions.Objects[name]
	settings, _ := doc["settings"].(document)
	enabled, present := settings[r.setting].(bool)
	if !present {
		if _, set := settings[r.setting]; set || prior.Settings[r.setting] == nil {
			return false, nil
		}
		var err error
		settings, err = checkedChildDocument(doc, "settings")
		if err != nil {
			return false, err
		}
		enabled = string(prior.Settings[r.setting]) == "true"
		settings[r.setting] = enabled
	}
	if exists && !c.ObjectSetting(name, "/settings/"+r.setting).Editable {
		return false, ErrChangeForbidden
	}
	field := r.field(c.policies[name])
	if field == "" {
		if !enabled {
			delete(settings, r.setting)
			return true, nil
		}
		keys := []string{r.key}
		for _, a := range c.definitions.FieldTypes[r.fieldType].Attributes {
			keys = append(keys, r.key+a.Suffix)
		}
		for _, key := range keys {
			_, used := prior.Fields[key]
			_, attr := c.attribute(name, key)
			if used || attr {
				return false, reservedFieldError(key)
			}
		}
		return true, r.create(doc, settings)
	}
	values, err := c.retainRelationField(name, field, doc, settings)
	if err != nil {
		return false, err
	}
	if values["deleted"] == true {
		return false, ErrChangeForbidden
	}
	delete(values, "archived")
	delete(values, "hidden")
	if enabled {
		return true, nil
	}
	// A paired or cascading endpoint cannot be archived independently.
	binding, _ := c.RelationBinding(name, field)
	hide := binding.Reversed || binding.InverseField != "" || prior.Relations[field].CascadeDelete
	if string(prior.Settings[r.setting]) == "false" {
		hide = !prior.Fields[field].Inactive()
	} else if !hide {
		hide, err = hasValues(name, field)
		if err != nil {
			return false, err
		}
	}
	if hide {
		values["hidden"] = true
	} else {
		values["archived"] = true
	}
	return true, nil
}

// ApplyGeneratedRelations preserves generated inverses and expands ownership
// switches before preview and save, including queued autosaves.
func (c *Catalog) ApplyGeneratedRelations(objects map[string]json.RawMessage, hasValues func(object, field string) (bool, error)) error {
	for _, name := range slices.Sorted(maps.Keys(objects)) {
		doc, err := parseSourceDocument(objects[name])
		if err != nil {
			return err
		}
		fields, _ := doc["fields"].(document)
		prior := c.definitions.Objects[name]
		for _, key := range slices.Sorted(maps.Keys(fields)) {
			if _, existing := prior.Fields[key]; !existing && reservedOwnershipKey(key) {
				return AtObjectSource(name, reservedFieldError(key))
			}
		}
		changed, err := c.retainPolymorphicInverses(name, doc)
		if err != nil {
			return AtObjectSource(name, err)
		}
		for _, r := range ownershipRelations {
			update, err := c.applyOwnershipSwitch(name, doc, r, hasValues)
			if err != nil {
				return AtObjectSource(name, err)
			}
			changed = changed || update
		}
		if changed {
			objects[name], err = json.Marshal(doc)
			if err != nil {
				return err
			}
		}
	}
	return nil
}
