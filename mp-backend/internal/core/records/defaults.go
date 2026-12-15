package records

import (
	"bytes"
	"encoding/json"
	"slices"

	"mpcrm/internal/core/metadata"
)

// FieldDefault holds normalized wire attributes. The publication owns the
// values, including any nested JSON. Assign copies them into one record.
type FieldDefault struct {
	Field   string
	Columns map[string]any
}

// CompileDefaults checks static defaults before accepting the publication.
// Actor, row and dynamic constraints depend on the actual graph at creation.
func CompileDefaults(c *metadata.Catalog) (map[string][]FieldDefault, error) {
	defaults := map[string][]FieldDefault{}
	for _, object := range slices.Sorted(c.RecordObjects()) {
		keys, _ := c.RecordFields(object)
		for _, key := range keys {
			f, ft, _ := c.RecordField(object, key)
			raw := f.Settings["defaultValue"]
			if raw == nil || string(raw) == "null" || flag(f, "archived") || flag(f, "deleted") {
				continue
			}
			columns, err := defaultColumns(key, f, ft, raw)
			if err != nil {
				issue := metadata.InvalidSetting("invalid_default", nil, err)
				return nil, metadata.AtObjectSource(object, metadata.AtSourcePath(metadata.SourcePointer("fields", key, "settings", "defaultValue"), issue))
			}
			defaults[object] = append(defaults[object], FieldDefault{Field: key, Columns: columns})
		}
	}
	return defaults, nil
}

func defaultColumns(key string, f metadata.Field, ft metadata.FieldType, raw json.RawMessage) (map[string]any, error) {
	if ft.Relation != "" || !hasValueCodec(ft) || f.IsCredential() {
		return nil, ErrInvalid
	}
	var value any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	attrs := map[string]any{}
	switch {
	case ft.Collection:
		attrs[key] = value
	case len(ft.Attributes) == 1:
		attrs[key+ft.Attributes[0].Suffix] = value
	default:
		// A definition uses role names, independent of the technical field key.
		item, ok := value.(map[string]any)
		if !ok || len(item) != len(ft.Attributes) {
			return nil, ErrInvalid
		}
		for _, a := range ft.Attributes {
			member, ok := item[a.Role]
			if !ok {
				return nil, ErrInvalid
			}
			attrs[key+a.Suffix] = member
		}
	}
	v, err := decodeField(key, f, ft, nil, attrs, constraintsFor(f))
	if err != nil {
		return nil, err
	}
	out := Input{Columns: map[string]any{}}
	v.materialize(key, ft, &out)
	return out.Columns, nil
}
