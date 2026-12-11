package metadata

import (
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
	t.Settings = nil // declaration shapes belong to metadata authoring
	t.Attributes = append([]AttributeTemplate(nil), t.Attributes...)
	return f, t, true
}

// RecordFields returns logical keys for the object in canonical order.
func (c *Catalog) RecordFields(object string) ([]string, bool) {
	o, ok := c.definitions.Objects[object]
	if !ok {
		return nil, false
	}
	return slices.Sorted(maps.Keys(o.Fields)), true
}
func (c *Catalog) RelationTargets(object, field string) []string {
	return slices.Clone(c.definitions.Objects[object].Relations[field].Targets)
}
