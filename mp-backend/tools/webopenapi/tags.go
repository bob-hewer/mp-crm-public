package main

import (
	"maps"

	"mpcrm/internal/core/records"
)

func extendTagSchemas(s map[string]obj) {
	object := func(properties obj, required ...string) obj {
		return obj{"type": "object", "properties": properties, "required": required, "additionalProperties": false}
	}
	key := obj{"type": "string", "pattern": "^[a-z][a-z0-9_]{0,62}$"}
	color := obj{"type": "string", "pattern": "^#[a-fA-F0-9]{6}$"}
	label := obj{"type": "string", "minLength": 1, "maxLength": records.MaxTagLabel}
	option := func(key, color obj) obj {
		return object(obj{
			"key": key, "label": label, "color": color, "active": obj{"type": "boolean"},
			"description": obj{"type": "string", "maxLength": records.MaxTagDescription},
		}, "key", "label", "color", "active")
	}
	s["TagOption"] = option(key, color)
	s["TagOptionInput"] = option(
		obj{"oneOf": []any{key, obj{"const": ""}}, "description": "Use an empty string to generate a stable key for a new option."},
		obj{"oneOf": []any{color, obj{"const": ""}}, "description": "An empty string selects the default color."},
	)
	catalog := func(item string) obj {
		return obj{
			"version": obj{"type": "integer", "minimum": 0, "maximum": records.MaxSafeInteger},
			"items":   obj{"type": "array", "maxItems": records.MaxTags, "items": ref(item)},
		}
	}
	s["TagCatalog"] = object(catalog("TagOption"), "version", "items")
	s["TagCatalogChange"] = object(catalog("TagOptionInput"), "version", "items")
	// POST identifies the same saved card or server-side draft as a candidate query.
	source := maps.Clone(s["QuerySource"]["properties"].(obj))
	source["label"] = label
	s["CreateTag"] = object(source, "object", "id", "label")
	selected := catalog("TagOption")
	selected["key"] = key
	s["CreatedTag"] = object(selected, "version", "items", "key")
}
