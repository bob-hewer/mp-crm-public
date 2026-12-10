package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"unicode/utf8"
)

func (f *Field) check() error {
	if f.Type != "string" && f.Type != "boolean" && f.Type != "integer" {
		return fmt.Errorf("unsupported input type %q", f.Type)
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
	if f.Enum != nil {
		if len(f.Enum) == 0 {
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
		value, err := f.normalize(f.Default)
		if err != nil {
			return fmt.Errorf("default: %w", err)
		}
		f.Default = value
	}
	return nil
}

// Normalize returns a fresh object with defaults applied only to absent keys.
// Integer values are always represented as int64 at the handler boundary.
func Normalize(fields map[string]Field, data map[string]any) (map[string]any, error) {
	if data == nil {
		return nil, errors.New("params: expected an object")
	}
	result := make(map[string]any, len(data))
	for name, value := range data {
		field, ok := fields[name]
		if !ok {
			return nil, fmt.Errorf("params.%s: unknown field", name)
		}
		checked, err := field.normalize(value)
		if err != nil {
			return nil, fmt.Errorf("params.%s: %w", name, err)
		}
		result[name] = checked
	}
	for name, field := range fields {
		if _, ok := data[name]; ok {
			continue
		}
		if field.Required {
			return nil, fmt.Errorf("params.%s: required field is missing", name)
		}
		if field.Default != nil {
			result[name] = field.Default
		}
	}
	return result, nil
}

func (f Field) normalize(value any) (any, error) {
	checked, err := f.normalizeScalar(value)
	if err != nil {
		return nil, err
	}
	if f.Enum != nil && !slices.Contains(f.Enum, checked) {
		return nil, fmt.Errorf("expected one of %v", f.Enum)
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
