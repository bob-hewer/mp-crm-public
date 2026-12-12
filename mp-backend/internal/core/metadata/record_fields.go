package metadata

import (
	"encoding/json"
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
		f.Settings["options"] = slices.Clone(list)
	}
	t.Settings = nil // declaration shapes belong to metadata authoring
	t.Attributes = append([]AttributeTemplate(nil), t.Attributes...)
	return f, t, true
}

type recordFieldIndex struct {
	keys, required []string
	input          map[string]string
}

func (f Field) UnconditionallyRequired() bool {
	if string(f.Settings["required"]) != "true" {
		return false
	}
	var rules map[string]json.RawMessage
	_ = json.Unmarshal(f.Settings["rules"], &rules)
	return rules["required"] == nil
}

func indexRecordFields(defs Definitions) map[string]recordFieldIndex {
	objects := make(map[string]recordFieldIndex, len(defs.Objects))
	for object, o := range defs.Objects {
		index := recordFieldIndex{keys: slices.Sorted(maps.Keys(o.Fields)), input: map[string]string{}}
		for _, key := range index.keys {
			f := o.Fields[key]
			t := defs.FieldTypes[f.Type]
			if t.Relation == "" && f.UnconditionallyRequired() && string(f.Settings["archived"]) != "true" && string(f.Settings["deleted"]) != "true" {
				index.required = append(index.required, key)
			}
			for attr := range t.RecordInputKeys(key) {
				index.input[attr] = key
			}
		}
		objects[object] = index
	}
	return objects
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
