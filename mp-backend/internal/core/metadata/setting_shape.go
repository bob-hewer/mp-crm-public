package metadata

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"unicode/utf8"
)

// SettingShape describes configuration JSON. It never evaluates a record
// predicate, computes a default value or checks a user's authority.
type SettingShape struct {
	Minimum      *int64                  `json:"minimum,omitempty"`
	Maximum      *int64                  `json:"maximum,omitempty"`
	Const        *bool                   `json:"const,omitempty"`
	Kind         string                  `json:"kind"`
	Properties   map[string]SettingShape `json:"properties,omitempty"`
	Required     []string                `json:"required,omitempty"`
	Items        *SettingShape           `json:"items,omitempty"`
	Values       *SettingShape           `json:"values,omitempty"`
	Alternatives []SettingShape          `json:"alternatives,omitempty"`
	Choices      []string                `json:"choices,omitempty"`
	MinItems     int                     `json:"minItems,omitempty"`
	MaxItems     int                     `json:"maxItems,omitempty"`
	MinLength    int                     `json:"minLength,omitempty"`
	MaxLength    int                     `json:"maxLength,omitempty"`

	itemKey string
}
type SettingDescription struct {
	SettingDefinition
	Shape *SettingShape `json:"shape,omitempty"`
}

func (s SettingShape) clone() SettingShape {
	if s.Minimum != nil {
		v := *s.Minimum
		s.Minimum = &v
	}
	if s.Maximum != nil {
		v := *s.Maximum
		s.Maximum = &v
	}
	if s.Const != nil {
		v := *s.Const
		s.Const = &v
	}
	s.Properties = maps.Clone(s.Properties)
	for k, v := range s.Properties {
		s.Properties[k] = v.clone()
	}
	s.Required = slices.Clone(s.Required)
	s.Choices = slices.Clone(s.Choices)
	if s.Items != nil {
		v := s.Items.clone()
		s.Items = &v
	}
	if s.Values != nil {
		v := s.Values.clone()
		s.Values = &v
	}
	s.Alternatives = slices.Clone(s.Alternatives)
	for i := range s.Alternatives {
		s.Alternatives[i] = s.Alternatives[i].clone()
	}
	return s
}

// A type can restrict a shared object schema to the controls it supports.
// Named object properties are selectable; list indices and document contents
// are instance data and cannot define the shape of an entire field type.
func declaredSettingShape(decl SettingDefinition) (SettingShape, error) {
	base, ok := structuredSettings[decl.Kind]
	if !ok {
		return SettingShape{}, fmt.Errorf("%q is not a structured setting kind", decl.Kind)
	}
	if decl.Members == nil {
		return base, nil
	}
	paths := make([][]string, 0, len(decl.Members))
	for _, member := range decl.Members {
		parts := pointerParts(member)
		if len(parts) == 0 {
			return SettingShape{}, fmt.Errorf("invalid property pointer %q", member)
		}
		paths = append(paths, parts)
	}
	return selectShapeMembers(base, paths)
}

func selectShapeMembers(base SettingShape, paths [][]string) (SettingShape, error) {
	if base.Kind != "object" {
		return SettingShape{}, errors.New("only named object members are selectable")
	}
	groups := map[string][][]string{}
	for _, parts := range paths {
		groups[parts[0]] = append(groups[parts[0]], parts[1:])
	}
	selected := make(map[string]SettingShape, len(groups))
	for _, name := range slices.Sorted(maps.Keys(groups)) {
		tails := groups[name]
		child, ok := base.Properties[name]
		if !ok {
			return SettingShape{}, fmt.Errorf("unknown setting member %q", name)
		}
		if slices.ContainsFunc(tails, func(p []string) bool { return len(p) == 0 }) {
			if len(tails) != 1 {
				return SettingShape{}, fmt.Errorf("overlapping or duplicate property %q", name)
			}
			selected[name] = child
		} else {
			nested, err := selectShapeMembers(child, tails)
			if err != nil {
				return SettingShape{}, fmt.Errorf("%s: %w", name, err)
			}
			selected[name] = nested
		}
	}
	for _, required := range base.Required {
		if _, ok := selected[required]; !ok {
			return SettingShape{}, fmt.Errorf("required property %q cannot be excluded", required)
		}
	}
	base.Properties = selected
	return base, nil
}

// AvailableTypeSettings also works for a type not yet used by an object.
// The caller applies manager rights before showing a particular field or property.
func (c *Catalog) AvailableTypeSettings(key string) (map[string]SettingDescription, bool) {
	ft, ok := c.definitions.FieldTypes[key]
	if !ok {
		return nil, false
	}
	out := make(map[string]SettingDescription, len(ft.Settings))
	for name, d := range cloneSettingDefinitions(ft.Settings) {
		entry := SettingDescription{SettingDefinition: d}
		if s, err := declaredSettingShape(d); err == nil {
			copy := s.clone()
			entry.Shape = &copy
		}
		out[name] = entry
	}
	return out, true
}

func (s SettingShape) path(parts []string) bool {
	if len(parts) == 0 {
		return true
	}
	switch s.Kind {
	case "object":
		member, ok := s.Properties[parts[0]]
		return ok && member.path(parts[1:])
	case "map":
		return s.Values != nil && parts[0] != "" && s.Values.path(parts[1:])
	case "array":
		_, ok := arrayIndex(parts[0])
		return ok && s.Items != nil && s.Items.path(parts[1:])
	case "oneOf":
		return slices.ContainsFunc(s.Alternatives, func(a SettingShape) bool { return a.path(parts) })
	default:
		return false
	}
}

func (s SettingShape) validate(v any) error {
	switch s.Kind {
	case "value":
		// Record codecs own typed defaults. Preserve this configuration literally.
		return nil
	case "text":
		x, ok := v.(string)
		if !ok {
			break
		}
		if len(s.Choices) > 0 && !slices.Contains(s.Choices, x) {
			return InvalidSetting("invalid_choice", nil, errors.New("unknown setting value"))
		}
		size := utf8.RuneCountInString(strings.TrimSpace(x))
		if size < s.MinLength || s.MaxLength > 0 && size > s.MaxLength {
			return InvalidSetting("length_out_of_range", shapeBounds(s.MinLength, s.MaxLength), errors.New("setting text length is out of bounds"))
		}
		return nil
	case "boolean":
		if b, ok := v.(bool); ok {
			if s.Const != nil && b != *s.Const {
				return InvalidSetting("invalid_choice", nil, fmt.Errorf("%w: expected %t", ambiguousSource, *s.Const))
			}
			return nil
		}
	case "integer":
		if n, ok := v.(json.Number); ok {
			if value, err := n.Int64(); err == nil {
				if s.Minimum != nil && value < *s.Minimum || s.Maximum != nil && value > *s.Maximum {
					params := map[string]any{}
					if s.Minimum != nil {
						params["min"] = *s.Minimum
					}
					if s.Maximum != nil {
						params["max"] = *s.Maximum
					}
					return InvalidSetting("value_out_of_range", params, fmt.Errorf("%w: integer out of bounds", ambiguousSource))
				}
				return nil
			}
		}
	case "document":
		// Predicates belong to the condition engine. Here only their envelope is declared.
		if _, ok := v.(map[string]any); ok {
			return nil
		}
	case "object", "map":
		o, ok := v.(map[string]any)
		if !ok {
			break
		}
		for _, k := range s.Required {
			if _, ok := o[k]; !ok {
				return AtSourcePath("/"+escapePointer(k), InvalidSetting("missing_member", nil, fmt.Errorf("missing property %q", k)))
			}
		}
		for _, k := range slices.Sorted(maps.Keys(o)) {
			member, ok := s.Properties[k]
			if !ok {
				if s.Values == nil {
					return AtSourcePath("/"+escapePointer(k), InvalidSetting("unknown_member", nil, fmt.Errorf("unknown property %q", k)))
				}
				member = *s.Values
			}
			if err := member.validate(o[k]); err != nil {
				return prefixSourcePath("/"+escapePointer(k), err)
			}
		}
		return nil
	case "array":
		a, ok := v.([]any)
		if !ok {
			break
		}
		if len(a) < s.MinItems || s.MaxItems > 0 && len(a) > s.MaxItems {
			return InvalidSetting("length_out_of_range", shapeBounds(s.MinItems, s.MaxItems), fmt.Errorf("%w: setting list length is out of bounds", ambiguousSource))
		}
		for i, item := range a {
			if err := s.Items.validate(item); err != nil {
				return sourceArrayIndex(fmt.Sprintf("/%d", i), s.itemKey, err)
			}
		}
		return nil
	case "oneOf":
		var nested []error
		for _, a := range s.Alternatives {
			err := a.validate(v)
			if err == nil {
				return nil
			}
			var precise *SourcePathError
			if errors.As(err, &precise) {
				nested = append(nested, err)
			}
		}
		if len(nested) == 1 {
			return nested[0]
		}
		if len(nested) > 1 {
			return fmt.Errorf("%w: value matches no declared form", ambiguousSource)
		}
		return errors.New("value does not match any declared form")
	}
	return expectedSettingType(s.Kind, fmt.Errorf("expected %s", s.Kind))
}

func shapeBounds(minimum, maximum int) map[string]any {
	params := map[string]any{"min": minimum}
	if maximum > 0 {
		params["max"] = maximum
	}
	return params
}
