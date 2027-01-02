package metadata

import (
	"bytes"
	"encoding/json"
	"maps"
	"slices"
	"strconv"

	"mpcrm/internal/core/expressions/formula"
)

// ManagerView is the public read model of the configuration manager. It
// contains metadata and no record values. Caller authorization is separate.
type ManagerView struct {
	MaxHops          int                             `json:"maxHops"`
	MessageOverrides map[string]map[string]string    `json:"messageOverrides,omitempty"`
	OptionCatalogs   map[string]ManagerOptionCatalog `json:"optionCatalogs,omitempty"`
	Revision         string                          `json:"revision"`
	Objects          []ManagerObjectView             `json:"objects"`
	FieldTypes       []ManagerTypeView               `json:"fieldTypes"`
	RelationTargets  []string                        `json:"relationTargets"`
}
type ManagerOptionCatalog struct {
	OptionCatalog
	MultiUse      bool   `json:"multiUse,omitempty"`
	PipelineBound bool   `json:"pipelineBound,omitempty"`
	ReadOnly      bool   `json:"readOnly,omitempty"`
	FactoryObject string `json:"factoryObject,omitempty"`
	FactoryField  string `json:"factoryField,omitempty"`
}
type ManagerObjectView struct {
	OverrideSource json.RawMessage    `json:"overrideSource,omitempty"`
	Key            string             `json:"key"`
	Instance       bool               `json:"instance"`
	Open           bool               `json:"open"`
	AddFields      bool               `json:"addFields"`
	AddRelations   bool               `json:"addRelations"`
	Properties     []ManagerProperty  `json:"properties,omitempty"`
	Fields         []ManagerFieldView `json:"fields,omitempty"`
}
type ManagerFieldView struct {
	GrantActions    []string               `json:"grantActions,omitempty"`
	CalculationKind string                 `json:"calculationKind,omitempty"`
	ScopeTarget     string                 `json:"scopeTarget,omitempty"`
	Program         *formula.Program       `json:"program,omitempty"`
	Key             string                 `json:"key"`
	Open            bool                   `json:"open"`
	Properties      []ManagerProperty      `json:"properties,omitempty"`
	Attributes      []ManagerAttributeView `json:"attributes,omitempty"`
}
type ManagerAttributeView struct {
	Key     string `json:"key"`
	Role    string `json:"role"`
	Open    bool   `json:"open"`
	Kind    string `json:"kind,omitempty"`
	Storage string `json:"storage,omitempty"`
}
type ManagerTypeView struct {
	Key             string              `json:"key"`
	InstanceVisible bool                `json:"instanceVisible"`
	InstanceOpen    bool                `json:"instanceOpen"`
	Composition     *ManagerComposition `json:"composition,omitempty"`
	Properties      []ManagerProperty   `json:"properties,omitempty"`
}
type ManagerComposition struct {
	Editable   bool                `json:"editable"`
	Collection bool                `json:"collection,omitempty"`
	Component  string              `json:"component,omitempty"`
	Relation   string              `json:"relation,omitempty"`
	Attributes []AttributeTemplate `json:"attributes"`
}
type ManagerProperty struct {
	Path        string              `json:"path"`
	Kind        string              `json:"kind"`
	Editable    bool                `json:"editable"`
	Value       json.RawMessage     `json:"value,omitempty"` // omitted when unset; a configured JSON null is retained
	Declaration *SettingDescription `json:"declaration,omitempty"`
}

// ValidObjectKey is the common identifier check for metadata authoring boundaries.
func ValidObjectKey(key string) bool { return validIdentifier(key, objectName) }

// ManagerEditView supplies replacement documents only on the manager GET.
// Preview and public schemas use the filtered descriptions alone.
func (c *Catalog) ManagerEditView() ManagerView {
	view := c.ManagerView()
	for i := range view.Objects {
		obj := &view.Objects[i]
		obj.OverrideSource = bytes.Clone(c.overrideSources[obj.Key])
	}
	return view
}

func (c *Catalog) ManagerView() ManagerView {
	v := ManagerView{MaxHops: c.MaxHops(), MessageOverrides: c.MessageOverrides(), Revision: c.Digest(), Objects: []ManagerObjectView{}, FieldTypes: []ManagerTypeView{}, RelationTargets: c.RelationTargetCandidates()}
	if len(c.definitions.OptionCatalogs) != 0 {
		// Warn about shared edits without exposing any hidden references.
		uses := c.catalogUsage()
		v.OptionCatalogs = map[string]ManagerOptionCatalog{}
		for id, list := range c.definitions.OptionCatalogs {
			source, fixed := c.factoryCatalogs[id]
			if fixed && !c.listedFieldAccess(source.object, source.field).Visible {
				continue
			}
			list.Names = maps.Clone(list.Names)
			list.Options = slices.Clone(list.Options)
			v.OptionCatalogs[id] = ManagerOptionCatalog{
				OptionCatalog: list, MultiUse: uses[id] > 1, PipelineBound: c.pipelineCatalogs[id],
				ReadOnly: c.readOnlyCatalog(id), FactoryObject: source.object, FactoryField: source.field,
			}
		}
	}
	if v.RelationTargets == nil {
		v.RelationTargets = []string{}
	}
	for _, key := range slices.Sorted(maps.Keys(c.definitions.Objects)) {
		access := c.ObjectAccess(key)
		if !access.Visible {
			continue
		}
		obj := c.definitions.Objects[key]
		policy := c.definitions.Protection["objects/"+key]
		summary := ManagerObjectView{
			Key: key, Instance: c.InstanceObject(key), Open: access.Open,
			AddFields: access.Open && policy.AddFields, AddRelations: access.Open && policy.AddRelations,
		}
		if obj.Deleted() {
			// A preview must identify the deletion. Subsequent reads need only
			// the reserved key and its status, never the retained definition.
			summary.Properties = []ManagerProperty{{Path: "/settings/deleted", Kind: "boolean", Value: json.RawMessage("true")}}
			v.Objects = append(v.Objects, summary)
			continue
		}
		if access.Open {
			summary.Properties = c.objectProperties(key, obj, policy)
		}
		byField := map[string][]ManagerAttributeView{}
		for _, attr := range c.attributes[key] {
			a := c.AttributeAccess(key, attr.Key)
			if !a.Visible {
				continue
			}
			role := ManagerAttributeView{Key: attr.Key, Role: attr.Role, Open: a.Open}
			if a.Open {
				role.Kind = attr.Kind
				role.Storage = attr.Storage
			}
			byField[attr.Field] = append(byField[attr.Field], role)
		}
		for _, field := range slices.Sorted(maps.Keys(obj.Fields)) {
			f := obj.Fields[field]
			a := c.listedFieldAccess(key, field)
			if !a.Visible {
				continue
			}
			entry := ManagerFieldView{Key: field, Open: a.Open, Attributes: byField[field]}
			if a.Open {
				entry.Program = c.VisibleProgram(key, field)
				entry.Properties = c.fieldProperties(f.Type, func(path string) SettingAccess { return c.FieldSetting(key, field, path) }, field, &f, obj.Relations[field])
				// Describe compatible endpoints using the same binding as ACL
				// validation, including the direction of many-to-many links.
				if access.Open && field != "createdBy" && c.FieldSetting(key, field, "/relation").Visible {
					for _, target := range []string{"User", "Group"} {
						if c.ValidScopeField(key, field, target) {
							entry.ScopeTarget = target
							break
						}
					}
				}
			} else if !obj.Inactive() && !c.definitions.FieldTypes[f.Type].Collection {
				// Closed settings do not preclude a lookup such as assignee.name.
				// Only describe a usable scalar at the already listed field key.
				use := c.AttributeUse(key, field)
				if use.Visible && use.Calculable && !use.ComponentOnly {
					if path, err := c.CalculationPath(key, field); err == nil && path.Attribute.Field == field {
						entry.CalculationKind = path.Kind
					}
				}
			}
			summary.Fields = append(summary.Fields, entry)
		}
		v.Objects = append(v.Objects, summary)
	}
	for _, typ := range slices.Sorted(maps.Keys(c.definitions.FieldTypes)) {
		ft := c.definitions.FieldTypes[typ]
		p := c.definitions.Protection["field-types/"+typ]
		composition := c.TypeCompositionAccess(typ)
		if !p.Visible && !composition.Visible {
			continue
		}
		entry := ManagerTypeView{Key: typ, InstanceVisible: p.Visible, InstanceOpen: p.Visible && p.Open}
		if composition.Visible {
			entry.Composition = &ManagerComposition{Editable: composition.Editable, Collection: ft.Collection, Component: ft.Component, Relation: ft.Relation, Attributes: slices.Clone(ft.Attributes)}
		}
		if entry.InstanceOpen {
			entry.Properties = c.fieldProperties(typ, func(path string) SettingAccess {
				if path == "/key" {
					return SettingAccess{Visible: fieldKeyVisible(ManagerProtection{}, p)}
				}
				if !validProperty("field", ft, pointerParts(path)) {
					return SettingAccess{}
				}
				return wholeProperty(p.Settings, path, p.SettingDefault)
			}, "", nil, Relation{})
		}
		v.FieldTypes = append(v.FieldTypes, entry)
	}
	return v
}

func (c *Catalog) objectProperties(object string, o Object, p ManagerProtection) []ManagerProperty {
	properties := propertyList{access: func(path string) SettingAccess { return c.ObjectSetting(object, path) }}
	declarations, _ := c.AvailableObjectSettings(object)
	for key, desc := range declarations {
		raw := o.Settings[key]
		if key == "objectType" {
			raw, _ = json.Marshal(c.ObjectType(object))
		}
		if raw == nil {
			for _, r := range ownershipRelations {
				if key == r.setting && r.field(c.policies[object]) != "" {
					raw = json.RawMessage("true")
				}
			}
		}
		if key == "indexes" {
			// Dropping just the hidden keys would change the constraints on save.
			choices := desc.Shape.Properties["fields"].Items.Properties["field"].Choices
			hidden := func(key string) bool { _, found := slices.BinarySearch(choices, key); return !found }
			indexes := c.indexes[object]
			if slices.ContainsFunc(indexes.Fields, func(i FieldIndex) bool { return hidden(i.Field) }) ||
				slices.ContainsFunc(indexes.Groups, func(g IndexGroup) bool { return slices.ContainsFunc(g.Fields, hidden) }) {
				raw = nil
			} else if raw == nil && len(indexes.Fields) > 0 {
				raw, _ = json.Marshal(indexes)
			}
		}
		if key == "translations" && !c.visibleTranslations(object, raw) {
			if c.ObjectSetting(object, "/settings/translations").Visible {
				properties.add(ManagerProperty{Path: "/settings/translations", Kind: desc.Kind, Declaration: &desc})
			}
			continue
		}
		if objectFieldSetting(key) && raw != nil {
			// A visible setting may reference a hidden field. Do not disclose its
			// identifier, even when the object allows choosing a different title.
			var title string
			if json.Unmarshal(raw, &title) != nil || !slices.Contains(desc.Choices, title) {
				raw = nil
			}
		}
		if key == "kanbanCreateInOptions" && raw != nil {
			var group string
			if json.Unmarshal(o.Settings["kanbanField"], &group) != nil ||
				!slices.Contains(declarations["kanbanField"].Choices, group) ||
				!c.FieldSetting(object, group, "/settings/options").Visible {
				raw = nil
			}
		}
		properties.collect("/settings/"+key, desc.Kind, nil, raw, &desc)
	}
	for k, raw := range o.Settings {
		if _, basic := baseObjectSettings[k]; basic {
			continue
		}
		properties.collect("/settings/"+escapePointer(k), "value", nil, raw, nil)
	}
	for path := range p.Settings {
		// Policies can explicitly expose a setting that has no value yet.
		if _, ok := properties.entries[path]; !ok && properties.access(path).Visible {
			properties.add(ManagerProperty{Path: path, Kind: "value", Editable: properties.access(path).Editable})
		}
	}
	return properties.sorted()
}
func (c *Catalog) fieldProperties(typ string, access func(string) SettingAccess, key string, field *Field, relation Relation) []ManagerProperty {
	ft := c.definitions.FieldTypes[typ]
	properties := propertyList{access: access}
	var keyValue, typeValue, relationValue json.RawMessage
	if field != nil {
		keyValue, _ = json.Marshal(key)
		typeValue, _ = json.Marshal(typ)
		if relation.Targets != nil {
			relationValue, _ = json.Marshal(relation)
		}
	}
	properties.collect("/key", "identifier", nil, keyValue, nil)
	properties.collect("/type", "fieldType", nil, typeValue, nil)
	if ft.Relation != "" {
		shape := SettingShape{Kind: "object", Properties: map[string]SettingShape{"targets": {Kind: "array", Items: &SettingShape{Kind: "objectKey"}}}}
		shape.Properties["cascadeDelete"] = SettingShape{Kind: "boolean"}
		if ft.Relation == "many" || ft.Relation == "one" {
			shape.Properties["inverseOf"] = SettingShape{Kind: "fieldKey"}
		}
		declaration := SettingDescription{SettingDefinition: SettingDefinition{Kind: "relation"}, Shape: &shape}
		properties.collect("/relation", "relation", &shape, relationValue, &declaration)
	}
	declarations, _ := c.AvailableTypeSettings(typ)
	for name, description := range declarations {
		if description.Members != nil && len(description.Members) == 0 {
			continue
		}
		var raw json.RawMessage
		if field != nil {
			raw = field.Settings[name]
		}
		properties.collect("/settings/"+escapePointer(name), description.Kind, description.Shape, raw, &description)
	}
	return properties.sorted()
}

type propertyList struct {
	access  func(string) SettingAccess
	entries map[string]ManagerProperty
}

func (p *propertyList) add(entry ManagerProperty) {
	if p.entries == nil {
		p.entries = map[string]ManagerProperty{}
	}
	p.entries[entry.Path] = entry
}
func (p *propertyList) sorted() []ManagerProperty {
	out := make([]ManagerProperty, 0, len(p.entries))
	for _, path := range slices.Sorted(maps.Keys(p.entries)) {
		out = append(out, p.entries[path])
	}
	return out
}

// collect emits a whole subtree only when effective access covers every
// descendant. A restricted aggregate can still have readable leaves. Their
// JSON pointers retain the original indices, without manufacturing null slots.
func (p *propertyList) collect(path, kind string, shape *SettingShape, raw json.RawMessage, desc *SettingDescription) {
	rights := p.access(path)
	if rights.Visible {
		p.add(ManagerProperty{Path: path, Kind: kind, Editable: rights.Editable, Value: bytes.Clone(raw), Declaration: desc})
		// With full rights a descriptor and its current value describe the entire
		// subtree. No child has a narrower permission requiring an extra row.
		if rights.Editable {
			return
		}
	}
	// Opaque JSON is only published as a whole when its pointer permits it.
	// Querying descendants individually where schemas permit them avoids
	// copying private sibling values into a public parent object or array.
	var obj map[string]json.RawMessage
	var items []json.RawMessage
	if len(raw) > 0 {
		switch raw[0] {
		case '{':
			_ = json.Unmarshal(raw, &obj)
		case '[':
			_ = json.Unmarshal(raw, &items)
		}
	}
	children := map[string]SettingShape{}
	var gather func(*SettingShape)
	gather = func(s *SettingShape) {
		if s == nil {
			return
		}
		for k, v := range s.Properties {
			children[k] = v
		}
		if s.Items != nil {
			for i := range items {
				children[strconv.Itoa(i)] = *s.Items
			}
		}
		if s.Values != nil {
			for k := range obj {
				children[k] = *s.Values
			}
		}
		for i := range s.Alternatives {
			gather(&s.Alternatives[i])
		}
	}
	gather(shape)
	for k := range obj {
		if _, ok := children[k]; !ok {
			children[k] = SettingShape{Kind: "value"}
		}
	}
	for i := range items {
		k := strconv.Itoa(i)
		if _, ok := children[k]; !ok {
			children[k] = SettingShape{Kind: "value"}
		}
	}
	for k, child := range children {
		value := obj[k]
		if items != nil {
			if i, ok := arrayIndex(k); ok && i < len(items) {
				value = items[i]
			}
		}
		p.collect(path+"/"+escapePointer(k), child.Kind, &child, value, nil)
	}
}
