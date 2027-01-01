// Package jsonutil decodes JSON documents without losing numbers or silently accepting duplicate properties.
package jsonutil

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"unicode/utf8"
)

// MaxDepth is the maximum nesting of a standalone document or value.
const MaxDepth = 32

// ParseObject reads one UTF-8 object with unique member names in every nested object.
func ParseObject(raw []byte) (map[string]any, error) {
	return ParseObjectWithDepth(raw, MaxDepth)
}

// ParseObjectWithDepth uses the supplied container limit for an enclosing document.
func ParseObjectWithDepth(raw []byte, maxDepth int) (map[string]any, error) {
	value, err := parseValue(raw, maxDepth)
	if err != nil {
		return nil, err
	}
	obj, ok := value.(map[string]any)
	if !ok {
		return nil, errors.New("expected a JSON object")
	}
	return obj, nil
}

// ParseValue reads one UTF-8 JSON value with exact numbers and unique member names.
func ParseValue(raw []byte) (any, error) { return parseValue(raw, MaxDepth) }

func parseValue(raw []byte, maxDepth int) (any, error) {
	if !utf8.Valid(raw) {
		return nil, errors.New("invalid UTF-8 in JSON")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	value, err := readValue(dec, 0, maxDepth)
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

func readValue(dec *json.Decoder, depth, maxDepth int) (any, error) {
	token, err := dec.Token()
	if err != nil {
		return nil, err
	}
	if _, container := token.(json.Delim); container && depth >= maxDepth {
		return nil, fmt.Errorf("JSON nesting exceeds %d levels", maxDepth)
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
			value, err := readValue(dec, depth+1, maxDepth)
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
			value, err := readValue(dec, depth+1, maxDepth)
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

// ReadValue consumes a single nested document from a streaming decoder.
// The caller owns envelope framing and selects UseNumber before the first token.
func ReadValue(dec *json.Decoder, maxDepth int) (any, error) {
	return readValue(dec, 0, maxDepth)
}
