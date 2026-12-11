package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"unicode/utf8"
)

const maxJSONDepth = 32

func decodeObject(raw []byte) (map[string]any, error) {
	value, err := parseJSON(raw)
	if err != nil {
		return nil, err
	}
	obj, ok := value.(map[string]any)
	if !ok {
		return nil, errors.New("expected a JSON object")
	}
	return obj, nil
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
