package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
)

func validateSettingDeclarations(settings map[string]SettingDefinition) error {
	for _, name := range slices.Sorted(maps.Keys(settings)) {
		decl := settings[name]
		if !validIdentifier(name, fieldName) {
			return fmt.Errorf("invalid setting name %q", name)
		}
		switch decl.Kind {
		case "text", "integer", "boolean", "textList", "decimalBound":
		default:
			if !isStructuredSettingKind(decl.Kind) {
				return fmt.Errorf("setting %q has unsupported kind %q", name, decl.Kind)
			}
		}
		if decl.Members != nil {
			if _, err := declaredSettingShape(decl); err != nil {
				return fmt.Errorf("setting %q members: %w", name, err)
			}
		}
		if decl.Kind != "integer" && (decl.Minimum != nil || decl.Maximum != nil || decl.IntegerChoices != nil) {
			return fmt.Errorf("setting %q can only declare integer constraints on an integer", name)
		}
		if decl.Minimum != nil && decl.Maximum != nil && *decl.Minimum > *decl.Maximum {
			return fmt.Errorf("setting %q has an inverted integer range", name)
		}
		if decl.IntegerChoices != nil {
			if len(decl.IntegerChoices) == 0 {
				return fmt.Errorf("setting %q must declare at least one integer choice", name)
			}
			seen := make(map[int64]bool, len(decl.IntegerChoices))
			for _, n := range decl.IntegerChoices {
				if seen[n] || !withinBounds(n, decl) {
					return fmt.Errorf("setting %q has a duplicate or out-of-range integer choice", name)
				}
				seen[n] = true
			}
		}
		if decl.Choices != nil {
			if decl.Kind != "text" || len(decl.Choices) == 0 {
				return fmt.Errorf("setting %q requires text and nonempty choices", name)
			}
			used := make(map[string]bool, len(decl.Choices))
			for _, choice := range decl.Choices {
				if choice == "" || used[choice] {
					return fmt.Errorf("setting %q has an empty or duplicate choice", name)
				}
				used[choice] = true
			}
		}
		// These declarations are consumed by the schema projector and record
		// projector respectively. Custom types cannot reinterpret their inputs.
		switch name {
		case "unique":
			return fmt.Errorf("unique belongs to object indexes")
		case "required":
			if decl.Kind != "boolean" {
				return fmt.Errorf("schema setting %q must be boolean", name)
			}
		case "access":
			if decl.Kind != "text" {
				return fmt.Errorf("record access setting %q must be text", name)
			}
		}
	}
	return nil
}

func validateSetting(declared map[string]SettingDefinition, name string, value any) error {
	decl, ok := declared[name]
	if !ok {
		return InvalidSetting("unknown_setting", nil, fmt.Errorf("field type has no such setting"))
	}
	switch decl.Kind {
	case "text":
		v, ok := value.(string)
		if !ok {
			return expectedSettingType("text", fmt.Errorf("expected text"))
		}
		if len(decl.Choices) > 0 && !slices.Contains(decl.Choices, v) {
			return InvalidSetting("invalid_choice", nil, fmt.Errorf("value is outside the declared choices"))
		}
	case "integer":
		v, ok := value.(json.Number)
		if !ok {
			return expectedSettingType("integer", fmt.Errorf("expected integer"))
		}
		n, err := v.Int64()
		if err != nil {
			return expectedSettingType("integer", fmt.Errorf("expected signed 64-bit integer"))
		}
		if !withinBounds(n, decl) {
			params := map[string]any{}
			if decl.Minimum != nil {
				params["min"] = *decl.Minimum
			}
			if decl.Maximum != nil {
				params["max"] = *decl.Maximum
			}
			code := "invalid_choice"
			if !withinBounds(n, decl) {
				code = "value_out_of_range"
			}
			return InvalidSetting(code, params, fmt.Errorf("value is outside the declared range"))
		}
		if len(decl.IntegerChoices) > 0 && !slices.Contains(decl.IntegerChoices, n) {
			return InvalidSetting("invalid_choice", nil, fmt.Errorf("value is outside the declared choices"))
		}
	case "decimalBound":
		switch v := value.(type) {
		case string: // The configuration preserves exact decimal text.
		case json.Number:
			if strings.ContainsAny(v.String(), ".eE") {
				return fmt.Errorf("expected decimal text or a JSON integer")
			}
		default:
			return fmt.Errorf("expected decimal text or a JSON integer")
		}
	case "boolean":
		if _, ok := value.(bool); !ok {
			return expectedSettingType("boolean", fmt.Errorf("expected boolean"))
		}
	case "textList":
		items, ok := value.([]any)
		if !ok {
			return expectedSettingType("array", fmt.Errorf("expected a list of strings"))
		}
		seen := make(map[string]bool, len(items))
		for i, item := range items {
			s, ok := item.(string)
			if !ok || s == "" {
				return AtSourcePath(fmt.Sprintf("/%d", i), fmt.Errorf("expected nonempty string"))
			}
			if seen[s] {
				return InvalidSetting("duplicate_member", nil, fmt.Errorf("%w: expected distinct strings", ambiguousSource))
			}
			seen[s] = true
		}
	default:
		return validateStructuredSetting(decl, value)
	}
	return nil
}

func withinBounds(n int64, decl SettingDefinition) bool {
	return (decl.Minimum == nil || n >= *decl.Minimum) && (decl.Maximum == nil || n <= *decl.Maximum)
}
