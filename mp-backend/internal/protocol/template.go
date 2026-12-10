package protocol

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

type segment struct{ literal, field string }

func (m *Message) check(raw any) error {
	if m.Schema.Type != "object" {
		return errors.New("message schema must describe an object")
	}
	if err := m.Schema.check(raw.(map[string]any)["schema"], schemaRoot); err != nil {
		return err
	}
	if m.Text != nil {
		parts, err := compileTemplate(*m.Text, m.Schema.Properties)
		if err != nil {
			return err
		}
		m.template = parts
	}
	return nil
}

func compileTemplate(pattern string, fields map[string]Field) ([]segment, error) {
	var parts []segment
	var literal strings.Builder
	for len(pattern) > 0 {
		i := strings.IndexAny(pattern, "{}")
		if i < 0 {
			literal.WriteString(pattern)
			break
		}
		literal.WriteString(pattern[:i])
		pattern = pattern[i:]
		if len(pattern) > 1 && pattern[0] == pattern[1] {
			literal.WriteByte(pattern[0])
			pattern = pattern[2:]
			continue
		}
		if pattern[0] == '}' {
			return nil, errors.New("unmatched closing brace in template")
		}
		name, rest, found := strings.Cut(pattern[1:], "}")
		if !found {
			return nil, errors.New("unclosed template field")
		}
		field, ok := fields[name]
		if !ok || !field.Required || !field.scalar() {
			return nil, fmt.Errorf("template field %q must be a required scalar property", name)
		}
		parts = append(parts, segment{literal: literal.String(), field: name})
		literal.Reset()
		pattern = rest
	}
	if literal.Len() > 0 {
		parts = append(parts, segment{literal: literal.String()})
	}
	return parts, nil
}

func (m Message) Validate(data map[string]any) (map[string]any, error) {
	return normalizeObject(m.Schema.Properties, data, "data")
}

func (m Message) Render(data map[string]any) (string, error) {
	data, err := m.Validate(data)
	if err != nil {
		return "", err
	}
	if m.Text == nil {
		encoded, err := json.MarshalIndent(data, "", "  ")
		return string(encoded), err
	}
	var out strings.Builder
	for _, part := range m.template {
		out.WriteString(part.literal)
		if part.field != "" {
			fmt.Fprint(&out, data[part.field])
		}
	}
	return out.String(), nil
}
