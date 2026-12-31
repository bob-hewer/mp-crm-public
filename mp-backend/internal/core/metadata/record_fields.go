package metadata

import (
	"encoding/json"
	"fmt"
	"iter"
	"maps"
	"slices"
)

// RecordField supplies the value contract of one field without copying the entire catalog.
// Returned settings and templates may be retained by the caller.
func (c *Catalog) RecordField(object, key string) (Field, FieldType, bool) {
	f, ok := c.definitions.Objects[object].Fields[key]
	if !ok {
		return Field{}, FieldType{}, false
	}
	t := c.definitions.FieldTypes[f.Type]
	f.Settings = cloneSettings(f.Settings)
	if list, ok := c.sharedOptions[relationKey{object, key}]; ok {
		f.Settings["options"] = slices.Clone(list.options)
	}
	t.Settings = nil // declaration shapes belong to metadata authoring
	t.Attributes = append([]AttributeTemplate(nil), t.Attributes...)
	return f, t, true
}

type recordFieldIndex struct {
	tagField               string
	keys, required, search []string
	input                  map[string]string
	schedule               RecordSchedule
	scheduleRoles          map[string]string
	protected              map[string]bool
	imageField, imageMode  string
}

// RecordImage returns the configured preview field and mode for a collection.
// The caller still checks read permission on the field for each record.
func (c *Catalog) RecordImage(object string) (field, mode string) {
	index := c.recordFields[object]
	return index.imageField, index.imageMode
}

// BaseEditable is the channel-independent state before evaluating conditions.
func (f Field) BaseEditable() bool {
	return string(f.Settings["editability"]) != `"read_only"`
}

func (f Field) EditCondition() json.RawMessage {
	var rules map[string]json.RawMessage
	_ = json.Unmarshal(f.Settings["rules"], &rules)
	return rules["editable"]
}

// ImmutableOnUpdate recognizes a sufficient predicate for unconditional
// closure on persisted rows, including the disjunction emitted on upgrade.
// All other predicates still need evaluation against the final write graph.
func (f Field) ImmutableOnUpdate() bool {
	if !f.BaseEditable() || f.Settings["rules"] == nil {
		return false
	}
	type test struct {
		Field, Op string
		Value     any
		Args      []json.RawMessage
	}
	var conditions []test
	if json.Unmarshal(f.EditCondition(), &conditions) != nil || len(conditions) != 1 {
		return false
	}
	persisted := func(n test) bool { return n.Field == PersistedOperand && n.Op == "eq" && n.Value == true }
	if conditions[0].Op != "or" {
		return persisted(conditions[0])
	}
	for _, arg := range conditions[0].Args {
		var node test
		if json.Unmarshal(arg, &node) == nil && persisted(node) {
			return true
		}
	}
	return false
}

func (f Field) UnconditionallyRequired() bool {
	if string(f.Settings["required"]) != "true" || f.Inactive() {
		return false
	}
	var rules map[string]json.RawMessage
	_ = json.Unmarshal(f.Settings["rules"], &rules)
	return rules["required"] == nil
}

func (c *Catalog) indexRecordFields() error {
	defs := c.definitions
	c.recordFields = make(map[string]recordFieldIndex, len(defs.Objects))
	for _, object := range slices.Sorted(maps.Keys(defs.Objects)) {
		o := defs.Objects[object]
		index := recordFieldIndex{keys: slices.Sorted(maps.Keys(o.Fields)), input: map[string]string{}, schedule: o.schedule()}
		index.scheduleRoles = c.scheduleRoles(object, index.schedule)
		hasImage := false
		for _, key := range index.keys {
			f := o.Fields[key]
			if raw := f.Settings["workflowService"]; raw != nil {
				var policy struct {
					PublishExternal bool `json:"publishExternal"`
				}
				if !slices.Contains(workflowTypes, f.Type) || string(f.Settings["hidden"]) != "true" || json.Unmarshal(raw, &policy) != nil {
					return AtObjectSource(object, AtSourcePath(SourcePointer("fields", key, "settings", "workflowService"), ErrInvalidChange))
				}
				if c.serviceFields == nil {
					c.serviceFields = map[string]map[string]bool{}
				}
				if c.serviceFields[object] == nil {
					c.serviceFields[object] = map[string]bool{}
				}
				c.serviceFields[object][key] = policy.PublishExternal
			}
			if tagSource(f) {
				index.tagField = key
			}
			t := defs.FieldTypes[f.Type]
			if string(f.Settings["protected"]) == "true" {
				if index.protected == nil {
					index.protected = map[string]bool{}
				}
				index.protected[key] = true
			}
			// Hiding an image or disabling its preview keeps the field active.
			// Only archiving or deleting it frees the slot for a replacement.
			if f.Type == "image" && !f.Inactive() {
				if hasImage {
					err := InvalidSetting("duplicate_image_field", nil, fmt.Errorf("%w: only one active image field is allowed", ambiguousSource))
					return AtObjectSource(object, AtSourcePath(SourcePointer("fields", key, "type"), err))
				}
				hasImage = true
				if c.AttributeUse(object, key).Visible {
					switch string(f.Settings["mode"]) {
					case `"avatar"`:
						index.imageField, index.imageMode = key, "avatar"
					case `"cover"`:
						index.imageField, index.imageMode = key, "cover"
					}
				}
			}
			if t.Relation == "" && f.UnconditionallyRequired() {
				index.required = append(index.required, key)
			}
			for attr := range t.RecordInputKeys(key) {
				index.input[attr] = key
			}
		}
		c.recordFields[object] = index
	}
	return nil
}

// RecordInputKeys enumerates the wire attributes accepted for one assignment.
func (t FieldType) RecordInputKeys(key string) iter.Seq[string] {
	return func(yield func(string) bool) {
		if t.Collection || t.Relation == "many" || t.Relation == "parents" {
			yield(key)
			return
		}
		for _, a := range t.Attributes {
			if a.Storage != "derived" && !yield(key+a.Suffix) {
				return
			}
		}
	}
}

// SearchFields returns the selected additional fields in snippet priority order.
// The title remains independent. Readers must authorize each attribute per row.
func (c *Catalog) SearchFields(object string) []string {
	return slices.Clone(c.recordFields[object].search)
}

func (c *Catalog) RecordObjects() iter.Seq[string] { return maps.Keys(c.recordFields) }

func (c *Catalog) HasRecordObject(object string) bool {
	_, ok := c.recordFields[object]
	return ok
}

func (c *Catalog) RecordInputField(object, attr string) (string, bool) {
	key, ok := c.recordFields[object].input[attr]
	return key, ok
}

// RequiredCreateFields includes only logical fields that require a value in
// the create command. Relation requirements depend on the complete graph.
func (c *Catalog) RequiredCreateFields(object string) iter.Seq[string] {
	return slices.Values(c.recordFields[object].required)
}

// RecordFields returns logical keys for the object in canonical order.
func (c *Catalog) RecordFields(object string) ([]string, bool) {
	index, ok := c.recordFields[object]
	return slices.Clone(index.keys), ok
}
func (c *Catalog) RelationTargets(object, field string) []string {
	return slices.Clone(c.definitions.Objects[object].Relations[field].Targets)
}
