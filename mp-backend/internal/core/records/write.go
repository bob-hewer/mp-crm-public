package records

import (
	"encoding/json"
	"errors"
	"maps"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
)

type Ref struct{ Object, ID string }
type Input struct {
	Values    map[string]FieldValue
	Columns   map[string]any
	Relations map[string][]Ref
}

func flag(f metadata.Field, key string) bool { return string(f.Settings[key]) == "true" }
func UnconditionallyRequired(f metadata.Field) bool {
	if !flag(f, "required") {
		return false
	}
	var rules map[string]json.RawMessage
	_ = json.Unmarshal(f.Settings["rules"], &rules)
	return rules["required"] == nil
}
func apiAllows(f metadata.Field, key string) bool {
	var api map[string]bool
	_ = json.Unmarshal(f.Settings["api"], &api)
	b, set := api[key]
	return !set || b
}

// hasValueCodec reports whether the repository can read and write every stored
// role of this shape. It must not drop an auxiliary value on a nested draft.
func hasValueCodec(t metadata.FieldType) bool {
	for _, a := range t.Attributes {
		if t.Relation == "" {
			if a.Storage != "column" {
				return false
			}
			continue
		}
		switch a.Role {
		case "id", "type":
			if a.Storage != "reference" {
				return false
			}
		case "name":
			if a.Storage != "derived" {
				return false
			}
		default:
			return false
		}
	}
	return true
}
func readable(c *metadata.Catalog, p access.Principal, object, key string, f metadata.Field, t metadata.FieldType) bool {
	if !hasValueCodec(t) || !c.FieldUse(object, key).Visible || f.IsCredential() || flag(f, "hidden") || flag(f, "archived") || flag(f, "deleted") || p.KeyID != "" && !apiAllows(f, "read") {
		return false
	}
	for _, a := range t.Attributes {
		if a.Kind != "result" && c.AttributeUse(object, key+a.Suffix).Visible {
			return true
		}
	}
	return false
}
func ReadableField(c *metadata.Catalog, p access.Principal, object, key string) bool {
	f, t, ok := c.RecordField(object, key)
	return ok && readable(c, p, object, key, f, t)
}
func WritableField(c *metadata.Catalog, p access.Principal, object, key string, create bool) bool {
	f, t, ok := c.RecordField(object, key)
	if !ok {
		return false
	}
	return writable(c, p, object, key, f, t, create)
}
func writable(c *metadata.Catalog, p access.Principal, object, key string, f metadata.Field, t metadata.FieldType, create bool) bool {
	if !hasValueCodec(t) || !c.FieldUse(object, key).Visible || f.IsCredential() || flag(f, "hidden") || flag(f, "archived") || flag(f, "deleted") || flag(f, "systemManaged") || p.KeyID != "" && !apiAllows(f, "write") {
		return false
	}
	switch f.Type {
	case "createdAt", "createdBy", "updatedAt", "updatedBy", "uuid", "auto_number", "lookup", "expression", "rollup":
		return false
	}
	switch string(f.Settings["editability"]) {
	case `"read_only"`:
		return false
	case `"api_only"`:
		if p.KeyID == "" {
			return false
		}
	case `"read_only_after_create"`:
		if !create {
			return false
		}
	}
	for _, a := range t.Attributes {
		if a.Storage != "derived" && !c.AttributeUse(object, key+a.Suffix).Visible {
			return false
		}
	}
	return true
}

// DecodeValues translates a command without a record identity (e.g. validation
// of a field editor). Graph saves use DecodeValuesFor to retain the draft UUID.
func DecodeValues(c *metadata.Catalog, p access.Principal, object string, values map[string]any, create bool) (Input, error) {
	return DecodeValuesFor(c, p, Ref{Object: object}, values, create)
}

func DecodeValuesFor(c *metadata.Catalog, p access.Principal, ref Ref, values map[string]any, create bool) (Input, error) {
	in, err := decodeCommand(c, p, ref, values, create, create)
	if err != nil {
		return Input{}, err
	}
	return in, nil
}

// DecodeDraftValues validates the explicitly edited fields of an incomplete
// record. Only preview may use a partial result alongside field diagnostics.
func DecodeDraftValues(c *metadata.Catalog, p access.Principal, ref Ref, values map[string]any, create bool) (Input, error) {
	return decodeCommand(c, p, ref, values, create, false)
}

func decodeCommand(c *metadata.Catalog, p access.Principal, ref Ref, values map[string]any, create, checkMissing bool) (Input, error) {
	fields, ok := c.RecordFields(ref.Object)
	if !ok {
		return Input{}, ErrNotFound
	}
	out := Input{Values: map[string]FieldValue{}, Columns: map[string]any{}, Relations: map[string][]Ref{}}
	used := map[string]bool{}
	var issues []error
	for _, key := range fields {
		f, t, _ := c.RecordField(ref.Object, key)
		supplied := false
		for _, attr := range inputKeys(key, t) {
			if _, exists := values[attr]; exists {
				supplied = true
				used[attr] = true
			}
		}
		can := writable(c, p, ref.Object, key, f, t, create)
		if !supplied {
			// Either end of a new edge may supply a required relation in this graph.
			if checkMissing && UnconditionallyRequired(f) && t.Relation == "" && !flag(f, "archived") && !flag(f, "deleted") {
				if !can {
					// The actor cannot repair or receive details about this
					// field. Its write restriction is not a source of data.
					issues = append(issues, ErrInvalid)
				} else {
					issues = append(issues, issue(key, "required"))
				}
			}
			continue
		}
		if !hasValueCodec(t) {
			issues = append(issues, issue(key, "unsupported_shape"))
			continue
		}
		if !can {
			return Input{}, ErrForbidden
		}
		value, e := decodeField(key, f, t, c.RelationTargets(ref.Object, key), values, true)
		if e != nil {
			issues = append(issues, e)
			continue
		}
		// ACL files identify roles by this immutable metadata identifier.
		if ref.Object == "Role" && key == "key" {
			if s, ok := values[key].(string); !ok || !metadata.ValidRoleKey(s) {
				issues = append(issues, issue(key, "invalid_role_key"))
				continue
			}
		}
		out.Values[key] = value
		value.materialize(key, t, &out)
	}
	for _, key := range slices.Sorted(maps.Keys(values)) {
		if !used[key] {
			issues = append(issues, issue(key, "unknown_attribute"))
		}
	}
	if len(issues) != 0 {
		return out, WithRecord(errors.Join(issues...), ref)
	}
	return out, nil
}
func inputKeys(key string, t metadata.FieldType) []string {
	if t.Collection || t.Relation == "many" || t.Relation == "parents" {
		return []string{key}
	}
	var keys []string
	for _, a := range t.Attributes {
		if a.Storage != "derived" {
			keys = append(keys, key+a.Suffix)
		}
	}
	return keys
}
