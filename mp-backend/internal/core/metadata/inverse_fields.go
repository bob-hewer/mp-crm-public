package metadata

import (
	"cmp"
	"encoding/json"
	"iter"
	"maps"
	"slices"
	"strconv"
	"strings"
)

// Deterministic order gives each new collection a stable key when several
// parent links compete for the same name in a single publication.
func (c *Catalog) polymorphicRelations() iter.Seq2[RelationBinding, []string] {
	return func(yield func(RelationBinding, []string) bool) {
		for _, owner := range slices.Sorted(maps.Keys(c.definitions.Objects)) {
			obj := c.definitions.Objects[owner]
			for _, key := range slices.Sorted(maps.Keys(obj.Relations)) {
				b, _ := c.RelationBinding(owner, key)
				if b.Reversed || (b.OwnerCardinality != "parent" && b.OwnerCardinality != "parents") || obj.Fields[key].Inactive() {
					continue
				}
				if !yield(b, obj.Relations[key].Targets) {
					return
				}
			}
		}
	}
}

func (c *Catalog) MissingInverseFields() bool {
	for b, targets := range c.polymorphicRelations() {
		for _, target := range targets {
			if b.InverseFor(target) == "" {
				return true
			}
		}
	}
	return false
}

// Reserve the collection and its generated attributes together. A previous
// endpoint may be staged in this document but still absent from the catalog.
func (c *Catalog) inverseKey(owner, target, qualifier string, staged map[string]any) string {
	occupied := func(key string) bool {
		_, stored := c.definitions.Objects[target].Fields[key]
		_, attr := c.attribute(target, key)
		_, pending := staged[key]
		_, ids := staged[strings.TrimSuffix(key, "Ids")]
		_, names := staged[strings.TrimSuffix(key, "Names")]
		return stored || attr || pending || ids || names || c.reservedFieldKey(key)
	}
	word := 1
	for word < len(owner) && owner[word] >= 'A' && owner[word] <= 'Z' {
		if word+1 < len(owner) && owner[word+1] >= 'a' && owner[word+1] <= 'z' {
			break
		}
		word++
	}
	base := strings.ToLower(owner[:word]) + owner[word:] + "s" + qualifier
	for n := 1; ; n++ {
		suffix := ""
		if n > 1 {
			suffix = strconv.Itoa(n)
		}
		key := base[:min(len(base), 63-len(suffix))] + suffix
		if !occupied(key) && !occupied(key+"Ids") && !occupied(key+"Names") && !IsDiscriminatorKey(key) {
			return key
		}
	}
}

// A closed factory object cannot accept instance-file overrides. Derive its
// read-only projections from already validated links, without granting manual
// authoring on the object or allowing a user-supplied field to impersonate one.
func (d sourceDefinitions) installProtectedInverses(c *Catalog) bool {
	staged := map[string]map[string]any{}
	for b, targets := range c.polymorphicRelations() {
		owner, key := b.OwnerObject, b.OwnerField
		for _, target := range targets {
			policy := d.Protection["objects/"+target]
			if b.InverseFor(target) != "" || policy.AddRelations && c.canAuthorTarget(owner) {
				continue
			}
			if staged[target] == nil {
				staged[target] = map[string]any{}
			}
			name := c.inverseKey(owner, target, "By"+strings.ToUpper(key[:1])+key[1:], staged[target])
			staged[target][name] = true
			dst := d.Objects[target]
			if dst.Fields == nil {
				dst.Fields = map[string]Field{}
			}
			if dst.Relations == nil {
				dst.Relations = map[string]Relation{}
			}
			if policy.Fields == nil {
				policy.Fields = map[string]ManagerProtection{}
			}
			dst.Fields[name] = Field{Type: "relation_many", Settings: map[string]json.RawMessage{"editability": []byte(`"read_only"`)}}
			dst.Relations[name] = Relation{Targets: []string{owner}, InverseOf: key}
			d.Objects[target] = dst
			policy.Fields[name] = ManagerProtection{Visible: true}
			d.Protection["objects/"+target] = policy
			d.factoryBindings[relationKey{target, name}] = factoryBinding{fieldType: "relation_many", cardinality: "many", inverseOf: key, targets: map[string]bool{owner: true}}
		}
	}
	return len(staged) > 0
}

// A client may have queued the rest of the parent document before seeing a
// generated field. Keep the accepted endpoint, including its manual settings.
func (c *Catalog) retainPolymorphicInverses(object string, doc document) (bool, error) {
	fields, _ := doc["fields"].(document)
	relations, _ := doc["relations"].(document)
	changed := false
	for key := range c.definitions.Objects[object].Relations {
		b, _ := c.RelationBinding(object, key)
		if !b.Reversed || (b.OwnerCardinality != "parent" && b.OwnerCardinality != "parents") || !c.FieldAccess(object, key).Open {
			continue
		}
		if _, exists := fields[key]; exists {
			continue
		}
		if _, exists := relations[key]; exists {
			continue
		}
		settings, err := checkedChildDocument(doc, "settings")
		if err != nil {
			return false, err
		}
		if _, err = c.retainStandardField(object, key, doc, settings); err != nil {
			return false, err
		}
		changed = true
	}
	return changed, nil
}

// ApplyInverseFields stages editable reverse declarations alongside the
// owner's source. Only a manager save has an accepted comparison catalog.
func (c *Catalog) ApplyInverseFields(previous *Catalog, source func(string) (map[string]any, error)) error {
	for b, targets := range c.polymorphicRelations() {
		allowed, changed := c.inverseCreation(previous, b, targets)
		for _, target := range targets {
			name := b.InverseFor(target)
			if name != "" && (!changed || c.creationEnabled(target, name) == allowed || !c.FieldSetting(target, name, "/settings/allowCreateRelation").Editable) {
				continue
			}
			doc, err := source(target)
			if err != nil {
				return err
			}
			fields, err := checkedChildDocument(doc, "fields")
			if err != nil {
				return err
			}
			if name != "" {
				field, ok := fields[name].(document)
				if !ok {
					return ErrChangeForbidden
				}
				settings, err := checkedChildDocument(field, "settings")
				if err != nil {
					return err
				}
				settings["allowCreateRelation"] = allowed
				continue
			}
			relations, err := checkedChildDocument(doc, "relations")
			if err != nil {
				return err
			}
			name = c.inverseKey(b.OwnerObject, target, "", fields)
			settings := document{}
			if !allowed {
				settings["allowCreateRelation"] = false
			}
			fields[name] = document{"type": "relation_many", "settings": settings}
			relations[name] = Relation{Targets: []string{b.OwnerObject}, InverseOf: b.OwnerField}
			if err := c.inverseCaption(b.OwnerObject, target, name, doc, settings); err != nil {
				return err
			}
		}
	}
	return nil
}

func (c *Catalog) inverseCaption(owner, target, name string, doc, settings document) error {
	for _, key := range []string{"pluralLabel", "label"} {
		if label := c.definitions.Objects[owner].Settings[key]; len(label) > 0 && c.ObjectSetting(owner, "/settings/"+key).Visible {
			settings["label"] = label
			break
		}
	}
	if !c.ObjectSetting(target, "/settings/translations").Editable {
		return nil
	}
	for locale, text := range c.Translations(owner) {
		if label := cmp.Or(text.PluralLabel, text.Label); label != "" {
			labels := doc
			for _, key := range []string{"settings", "translations", locale, "fields"} {
				var err error
				labels, err = checkedChildDocument(labels, key)
				if err != nil {
					return err
				}
			}
			labels[name] = label
		}
	}
	return nil
}

func (c *Catalog) creationEnabled(object, key string) bool {
	return string(c.definitions.Objects[object].Fields[key].Settings["allowCreateRelation"]) != "false"
}

// Preserve a legacy blanket denial on upgrade. New relations start with
// independent directions. An explicit change on one reverse field applies
// to all editable parents, while a restart leaves each accepted value alone.
func (c *Catalog) inverseCreation(previous *Catalog, b RelationBinding, targets []string) (allowed, changed bool) {
	allowed = previous != nil || c.creationEnabled(b.OwnerObject, b.OwnerField)
	for _, target := range targets {
		key := b.InverseFor(target)
		if key == "" || !c.FieldAccess(target, key).Open {
			continue
		}
		allowed = c.creationEnabled(target, key)
		if previous != nil {
			if _, ok := previous.RelationBinding(target, key); ok && previous.creationEnabled(target, key) != allowed {
				return allowed, true
			}
		}
	}
	return allowed, false
}
