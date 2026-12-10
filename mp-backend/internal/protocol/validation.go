package protocol

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"unicode/utf8"
)

type fieldScope int

const (
	inputField fieldScope = iota
	outputProperty
	schemaRoot
	arrayElement
)

func (f *Field) check(raw any, scope fieldScope) error {
	keys := raw.(map[string]any)
	if scope != inputField && (f.CLI != nil || f.Default != nil) {
		return errors.New("cli and default belong only to input parameters")
	}
	if scope == inputField && (f.CLI == nil || !f.scalar()) {
		return errors.New("input parameters require a scalar type and cli flags")
	}
	if (scope == arrayElement || scope == schemaRoot) && keys["required"] != nil {
		return errors.New("required applies only to named fields")
	}
	if f.Min != nil && f.Max != nil && *f.Min > *f.Max {
		return errors.New("min exceeds max")
	}
	if f.MinLength != nil && *f.MinLength < 0 {
		return errors.New("minLength must be nonnegative")
	}
	if (f.Min != nil || f.Max != nil) && f.Type != "integer" {
		return errors.New("min and max apply only to integers")
	}
	if f.MinLength != nil && f.Type != "string" {
		return errors.New("minLength applies only to strings")
	}
	if (f.Properties != nil) != (f.Type == "object") {
		return errors.New("object fields require properties, other fields cannot have properties")
	}
	if (f.Items != nil) != (f.Type == "array") {
		return errors.New("array fields require items, other fields cannot have items")
	}
	switch f.Type {
	case "object":
		for name, property := range f.Properties {
			if !validName.MatchString(name) {
				return fmt.Errorf("invalid property name %q", name)
			}
			if err := property.check(keys["properties"].(map[string]any)[name], outputProperty); err != nil {
				return fmt.Errorf("%s: %w", name, err)
			}
			f.Properties[name] = property
		}
	case "array":
		if err := f.Items.check(keys["items"], arrayElement); err != nil {
			return fmt.Errorf("items: %w", err)
		}
	case "string", "integer", "boolean":
	default:
		return fmt.Errorf("unknown field type %q", f.Type)
	}

	if f.Enum != nil {
		if len(f.Enum) == 0 || !f.scalar() {
			return errors.New("enum requires one or more scalar values")
		}
		seen := map[any]bool{}
		for i, v := range f.Enum {
			normalized, err := f.normalizeScalar(v)
			if err != nil {
				return fmt.Errorf("enum[%d]: %w", i, err)
			}
			if seen[normalized] {
				return fmt.Errorf("duplicate enum value %v", normalized)
			}
			seen[normalized] = true
			f.Enum[i] = normalized
		}
	}
	if f.Default != nil {
		if f.Required {
			return errors.New("a required field cannot have a default")
		}
		value, err := f.normalize(f.Default, "default")
		if err != nil {
			return err
		}
		f.Default = value
	}
	return nil
}

func (f Field) scalar() bool { return f.Type == "string" || f.Type == "boolean" || f.Type == "integer" }

// Normalize returns a fresh object with defaults applied only to absent keys.
// Integer values are always represented as int64 at the handler boundary.
func Normalize(fields map[string]Field, data map[string]any) (map[string]any, error) {
	return normalizeObject(fields, data, "params")
}

func normalizeObject(fields map[string]Field, data map[string]any, path string) (map[string]any, error) {
	if data == nil {
		return nil, fmt.Errorf("%s: expected an object", path)
	}
	result := make(map[string]any, len(data))
	for name, value := range data {
		field, ok := fields[name]
		if !ok {
			return nil, fmt.Errorf("%s.%s: unknown field", path, name)
		}
		checked, err := field.normalize(value, path+"."+name)
		if err != nil {
			return nil, err
		}
		result[name] = checked
	}
	for name, field := range fields {
		if _, ok := data[name]; ok {
			continue
		}
		if field.Required {
			return nil, fmt.Errorf("%s.%s: required field is missing", path, name)
		}
		if field.Default != nil {
			result[name] = field.Default
		}
	}
	return result, nil
}

func (f Field) normalize(value any, path string) (any, error) {
	switch f.Type {
	case "object":
		obj, ok := value.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("%s: expected an object", path)
		}
		return normalizeObject(f.Properties, obj, path)
	case "array":
		list, ok := value.([]any)
		if !ok || list == nil {
			return nil, fmt.Errorf("%s: expected an array", path)
		}
		out := make([]any, len(list))
		for i, item := range list {
			checked, err := f.Items.normalize(item, fmt.Sprintf("%s[%d]", path, i))
			if err != nil {
				return nil, err
			}
			out[i] = checked
		}
		return out, nil
	}
	checked, err := f.normalizeScalar(value)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if f.Enum != nil && !slices.Contains(f.Enum, checked) {
		return nil, fmt.Errorf("%s: expected one of %v", path, f.Enum)
	}
	return checked, nil
}
func (f Field) normalizeScalar(v any) (any, error) {
	switch f.Type {
	case "string":
		s, ok := v.(string)
		if !ok || !utf8.ValidString(s) {
			return nil, errors.New("expected a UTF-8 string")
		}
		if f.MinLength != nil && int64(utf8.RuneCountInString(s)) < *f.MinLength {
			return nil, fmt.Errorf("minimum length is %d", *f.MinLength)
		}
		return s, nil
	case "boolean":
		b, ok := v.(bool)
		if !ok {
			return nil, errors.New("expected a boolean")
		}
		return b, nil
	case "integer":
		n, ok := integer(v)
		if !ok {
			return nil, errors.New("expected a signed 64-bit integer")
		}
		if f.Min != nil && n < *f.Min {
			return nil, fmt.Errorf("minimum value is %d", *f.Min)
		}
		if f.Max != nil && n > *f.Max {
			return nil, fmt.Errorf("maximum value is %d", *f.Max)
		}
		return n, nil
	default:
		return nil, fmt.Errorf("expected a scalar field, got %q", f.Type)
	}
}

var integerSyntax = regexp.MustCompile(`^-?(0|[1-9][0-9]*)$`)

func integer(v any) (int64, bool) {
	switch n := v.(type) {
	case int:
		return int64(n), true
	case int8:
		return int64(n), true
	case int16:
		return int64(n), true
	case int32:
		return int64(n), true
	case int64:
		return n, true
	case json.Number:
		if !integerSyntax.MatchString(n.String()) {
			return 0, false
		}
		value, err := strconv.ParseInt(n.String(), 10, 64)
		return value, err == nil
	default:
		return 0, false
	}
}

// Value reads a normalized field without making handlers depend on HTTP or CLI.
func Value[T any](data map[string]any, name string) (T, error) {
	var zero T
	v, ok := data[name]
	if !ok {
		return zero, fmt.Errorf("missing field %q", name)
	}
	checked, ok := v.(T)
	if !ok {
		return zero, fmt.Errorf("field %q: expected %T, got %T", name, zero, v)
	}
	return checked, nil
}
