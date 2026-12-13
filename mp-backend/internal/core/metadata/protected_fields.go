package metadata

import "maps"

// HasSameProtectedFields compares effective settings, including new and
// removed fields. Explicit false and an omitted setting are equivalent.
// Ordinary business objects without protected fields can be added freely.
func (c *Catalog) HasSameProtectedFields(prior *Catalog) bool {
	if c == nil || prior == nil {
		return false
	}
	for object, index := range prior.recordFields {
		if !maps.Equal(index.protected, c.recordFields[object].protected) {
			return false
		}
	}
	for object, index := range c.recordFields {
		if _, existed := prior.recordFields[object]; !existed && len(index.protected) > 0 {
			return false
		}
	}
	return true
}

// RestrictProtectedSetting makes the existing property read-only for a
// delegated editor, both on existing fields and on new field templates.
// Manager views are caller-owned copies. No extra per-field flag is sent.
func (v *ManagerView) RestrictProtectedSetting() {
	restrict := func(props []ManagerProperty) {
		for i := range props {
			if props[i].Path == "/settings/protected" {
				props[i].Editable = false
				return
			}
		}
	}
	for _, obj := range v.Objects {
		for _, field := range obj.Fields {
			restrict(field.Properties)
		}
	}
	for _, typ := range v.FieldTypes {
		restrict(typ.Properties)
	}
}
