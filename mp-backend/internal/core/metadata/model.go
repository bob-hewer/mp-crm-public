// Package metadata compiles object definitions into the attributes shared by CRM consumers.
package metadata

import (
	"bytes"
	"encoding/json"
	"maps"
	"slices"
)

type Definitions struct {
	Messages              map[string]map[string]string `json:"messages,omitempty"`
	OptionCatalogs        map[string]OptionCatalog     `json:"optionCatalogs,omitempty"`
	RoleDefinitionsDigest string                       `json:"roleDefinitionsDigest,omitempty"`
	// Only the effective ACL fingerprint belongs in the schema acceptance receipt.
	ACLDigest  string                       `json:"aclDigest,omitempty"`
	Protection map[string]ManagerProtection `json:"protection,omitempty"`
	FieldTypes map[string]FieldType         `json:"fieldTypes"`
	Objects    map[string]Object            `json:"objects"`
}

type SettingDefinition struct {
	// Members selects named properties of a structured setting by JSON pointer.
	// An absent list enables the whole shape; an empty list selects none.
	Members        []string `json:"members,omitzero"`
	Kind           string   `json:"kind"`
	Choices        []string `json:"choices,omitempty"`
	Minimum        *int64   `json:"minimum,omitempty"`
	Maximum        *int64   `json:"maximum,omitempty"`
	IntegerChoices []int64  `json:"integerChoices,omitempty"`
}

type FieldType struct {
	Settings   map[string]SettingDefinition `json:"settings,omitempty"`
	Collection bool                         `json:"collection,omitempty"`
	Attributes []AttributeTemplate          `json:"attributes"`
	Component  string                       `json:"component,omitempty"`
	Relation   string                       `json:"relation,omitempty"`
}

type AttributeTemplate struct {
	Role    string `json:"role"`
	Suffix  string `json:"suffix"`
	Kind    string `json:"kind"`
	Storage string `json:"storage"`
}

type Object struct {
	Fields    map[string]Field           `json:"fields"`
	Relations map[string]Relation        `json:"relations"`
	Settings  map[string]json.RawMessage `json:"settings,omitempty"`
}

type Field struct {
	Type     string                     `json:"type"`
	Settings map[string]json.RawMessage `json:"settings,omitempty"`
}

type Relation struct {
	// CascadeDelete applies to this endpoint when its last active peer is deleted.
	CascadeDelete bool     `json:"cascadeDelete,omitempty"`
	InverseOf     string   `json:"inverseOf,omitempty"`
	Targets       []string `json:"targets"`
}

// Attribute is a generated value owned by a logical field. Storage distinguishes
// a physical column, reference data and a value derived when reading a record.
type Attribute struct {
	Key     string `json:"key"`
	Field   string `json:"field"`
	Role    string `json:"role"`
	Kind    string `json:"kind"`
	Storage string `json:"storage"`
}

// Catalog is an immutable compiled snapshot. Its digest covers normalized
// definitions, including the templates used to derive every attribute.
type Catalog struct {
	layers           *Layers
	maxHops          int
	taskFieldScopes  map[string]string
	overrideSources  map[string]json.RawMessage
	serviceFields    map[string]map[string]bool
	workflowSteps    bool
	factoryCatalogs  map[string]relationKey
	indexes          map[string]ObjectIndexes
	uniqueFields     map[relationKey]bool
	sharedOptions    map[relationKey]optionBinding
	pipelineCatalogs map[string]bool

	programs                              map[relationKey]fieldProgram
	recordFields                          map[string]recordFieldIndex
	roleDefinitions                       map[string]RoleTemplate
	initializedRoles                      map[string]string
	onlyRoleACL                           bool
	sourceFiles                           map[string][]byte
	roleKeys                              roleKeyIndex
	resourcePolicies                      resourcePolicies
	installationObjects                   map[string]bool
	missingObjectPolicies                 []string
	factoryObjectRoles, customObjectRoles map[string]map[string]bool
	factoryACLDefaults                    ObjectACL
	factoryPolicies                       map[string]ObjectACL
	policies                              map[string]ObjectACL
	definitions                           Definitions
	digest                                string
	bindings                              map[relationKey]RelationBinding
	attributes                            map[string][]Attribute
}

func (c *Catalog) MaxHops() int                         { return c.maxHops }
func (c *Catalog) Definitions() Definitions             { return cloneDefinitions(c.definitions) }
func (c *Catalog) Digest() string                       { return c.digest }
func (c *Catalog) Attributes(object string) []Attribute { return slices.Clone(c.attributes[object]) }

// AvailableSettings includes declarations with no configured field value. The
// metadata manager must still filter the declarations using its protection policy.
func (c *Catalog) AvailableSettings(object, field string) (map[string]SettingDefinition, bool) {
	f, ok := c.definitions.Objects[object].Fields[field]
	if !ok {
		return nil, false
	}
	return cloneSettingDefinitions(c.definitions.FieldTypes[f.Type].Settings), true
}

func cloneSettingDefinitions(in map[string]SettingDefinition) map[string]SettingDefinition {
	if len(in) == 0 {
		return nil
	}
	out := maps.Clone(in)
	for key, decl := range out {
		decl.Members = slices.Clone(decl.Members)
		slices.Sort(decl.Members)
		decl.Choices = slices.Clone(decl.Choices)
		decl.IntegerChoices = slices.Clone(decl.IntegerChoices)
		if decl.Maximum != nil {
			upper := *decl.Maximum
			decl.Maximum = &upper
		}
		if decl.Minimum != nil {
			lower := *decl.Minimum
			decl.Minimum = &lower
		}
		out[key] = decl
	}
	return out
}

func cloneDefinitions(d Definitions) Definitions {
	types := maps.Clone(d.FieldTypes)
	for name, ft := range types {
		ft.Attributes = slices.Clone(ft.Attributes)
		ft.Settings = cloneSettingDefinitions(ft.Settings)
		types[name] = ft
	}
	objects := maps.Clone(d.Objects)
	for name, object := range objects {
		object.Settings = cloneSettings(object.Settings)
		object.Fields = maps.Clone(object.Fields)
		for key, field := range object.Fields {
			field.Settings = cloneSettings(field.Settings)
			object.Fields[key] = field
		}
		object.Relations = maps.Clone(object.Relations)
		for key, relation := range object.Relations {
			relation.Targets = slices.Clone(relation.Targets)
			object.Relations[key] = relation
		}
		objects[name] = object
	}
	return Definitions{Messages: cloneMessages(d.Messages), OptionCatalogs: cloneCatalogs(d.OptionCatalogs), RoleDefinitionsDigest: d.RoleDefinitionsDigest, ACLDigest: d.ACLDigest, FieldTypes: types, Objects: objects, Protection: cloneProtection(d.Protection)}
}

func cloneSettings(in map[string]json.RawMessage) map[string]json.RawMessage {
	if len(in) == 0 {
		return nil
	}
	out := maps.Clone(in)
	for key, value := range out {
		out[key] = bytes.Clone(value)
	}
	return out
}
