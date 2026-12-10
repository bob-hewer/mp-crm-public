// Package protocol interprets the shared CLI and control protocol catalog.
package protocol

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"reflect"
	"strings"
	"unicode/utf8"
)

const (
	maxCatalogBytes = 1 << 20
	maxJSONDepth    = 32
)

// Decode reads a single JSON value, preserving integer spelling and requiring
// unique keys and exact field names. Null in dynamic data reaches its schema.
func Decode(raw []byte, target any) error {
	tree, err := parseJSON(raw)
	if err != nil {
		return err
	}
	return decodeTree(raw, tree, target, false)
}

func parseJSON(raw []byte) (any, error) {
	if !utf8.Valid(raw) {
		return nil, errors.New("invalid UTF-8 in JSON")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	value, err := readValue(dec, 0)
	if err != nil {
		return nil, err
	}
	if _, err = dec.Token(); err != io.EOF {
		if err != nil {
			return nil, err
		}
		return nil, errors.New("unexpected data after JSON value")
	}
	return value, nil
}

func readValue(dec *json.Decoder, depth int) (any, error) {
	token, err := dec.Token()
	if err != nil {
		return nil, err
	}
	if _, container := token.(json.Delim); container && depth >= maxJSONDepth {
		return nil, fmt.Errorf("JSON nesting exceeds %d levels", maxJSONDepth)
	}
	switch token {
	case json.Delim('{'):
		fields := map[string]any{}
		for dec.More() {
			key, err := dec.Token()
			if err != nil {
				return nil, err
			}
			name, ok := key.(string)
			if !ok {
				return nil, errors.New("expected JSON property name")
			}
			if _, exists := fields[name]; exists {
				return nil, fmt.Errorf("duplicate JSON key %q", name)
			}
			value, err := readValue(dec, depth+1)
			if err != nil {
				return nil, err
			}
			fields[name] = value
		}
		_, err = dec.Token()
		return fields, err
	case json.Delim('['):
		values := []any{}
		for dec.More() {
			value, err := readValue(dec, depth+1)
			if err != nil {
				return nil, err
			}
			values = append(values, value)
		}
		_, err = dec.Token()
		return values, err
	default:
		return token, nil
	}
}

func decodeTree(raw []byte, tree any, target any, forbidNull bool) error {
	typ := reflect.TypeOf(target)
	if typ == nil || typ.Kind() != reflect.Pointer || reflect.ValueOf(target).IsNil() {
		return errors.New("JSON destination must be a non-nil pointer")
	}
	// The standard decoder matches struct keys case-insensitively and accepts
	// null for scalar fields. Neither behavior is part of the wire grammar.
	if err := checkShape(tree, typ.Elem(), forbidNull); err != nil {
		return err
	}
	switch out := target.(type) {
	case *any:
		*out = tree
		return nil
	case *map[string]any:
		if obj, ok := tree.(map[string]any); ok {
			*out = obj
			return nil
		}
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	dec.DisallowUnknownFields()
	return dec.Decode(target)
}

func checkShape(value any, typ reflect.Type, forbidNull bool) error {
	for typ.Kind() == reflect.Pointer {
		typ = typ.Elem()
	}
	if value == nil {
		if forbidNull || (typ.Kind() != reflect.Interface && typ.Kind() != reflect.Map && typ.Kind() != reflect.Slice) {
			return errors.New("null is not allowed")
		}
		return nil
	}
	if typ == reflect.TypeFor[json.RawMessage]() {
		return nil
	}
	switch typ.Kind() {
	case reflect.Struct:
		obj, ok := value.(map[string]any)
		if !ok {
			return errors.New("expected an object")
		}
		known := 0
		for f := range typ.Fields() {
			name, _, _ := strings.Cut(f.Tag.Get("json"), ",")
			if !f.IsExported() || name == "-" {
				continue
			}
			if name == "" {
				name = f.Name
			}
			item, exists := obj[name]
			if !exists {
				if f.Tag.Get("presence") == "required" {
					return fmt.Errorf("missing %s", name)
				}
				continue
			}
			known++
			if err := checkShape(item, f.Type, forbidNull); err != nil {
				return fmt.Errorf("%s: %w", name, err)
			}
		}
		if known != len(obj) {
			return errors.New("unknown JSON property")
		}
	case reflect.Map:
		obj, ok := value.(map[string]any)
		if !ok {
			return errors.New("expected an object")
		}
		for name, item := range obj {
			if err := checkShape(item, typ.Elem(), forbidNull); err != nil {
				return fmt.Errorf("%s: %w", name, err)
			}
		}
	case reflect.Slice:
		if items, ok := value.([]any); ok {
			for i, item := range items {
				if err := checkShape(item, typ.Elem(), forbidNull); err != nil {
					return fmt.Errorf("[%d]: %w", i, err)
				}
			}
		}
	}
	return nil
}
