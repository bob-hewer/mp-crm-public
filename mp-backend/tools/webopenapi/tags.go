package main

import (
	"maps"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/records"
)

func extendTagSchemas(s map[string]obj) {
	object := func(properties obj, required ...string) obj {
		return obj{"type": "object", "properties": properties, "required": required, "additionalProperties": false}
	}
	key := ref("OptionKey")
	search := maps.Clone(s["RecordSearch"]["properties"].(obj))
	delete(search, "search")
	search["tag"] = key
	search["cursor"] = obj{"type": "string", "minLength": 1, "description": "Continue a previous exact tag search with the same tag and image options."}
	s["TagSearch"] = object(search, "tag")
	s["SearchPage"]["properties"].(obj)["nextCursor"] = obj{"type": "string", "minLength": 1, "description": "Returned only when more tagged records are available."}
	color := obj{"oneOf": []any{
		obj{"type": "string", "enum": []string{"primary", "secondary", "neutral", "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal", "cyan", "sky", "blue", "indigo", "violet", "purple", "fuchsia", "pink", "rose"}},
		obj{"type": "string", "pattern": "^#[a-fA-F0-9]{6}$"},
	}}
	label := obj{"type": "string", "minLength": 1, "maxLength": records.MaxTagLabel}
	s["TagLabels"] = obj{"type": "object", "properties": obj{"ru": label, "en": label}, "additionalProperties": false}
	option := func(key, color obj) obj {
		return object(obj{
			"key": key, "label": label, "color": color, "active": obj{"type": "boolean"},
			"labels":      ref("TagLabels"),
			"icon":        obj{"type": "string", "maxLength": 100, "pattern": "^([a-z0-9]+(-[a-z0-9]+)*)?$", "description": "Tabler icon name, optionally ending in -filled."},
			"description": obj{"type": "string", "maxLength": records.MaxTagDescription},
		}, "key", "label", "color", "active")
	}
	s["TagOption"] = option(key, color)
	s["TagOptionInput"] = option(
		obj{"oneOf": []any{key, obj{"const": ""}}, "description": "Choose a stable key on creation or use an empty string to generate it from the name. Keep the published key on edits."},
		obj{"oneOf": []any{color, obj{"const": ""}}, "description": "An empty string selects neutral."},
	)
	catalog := func(item string) obj {
		return obj{
			"version": obj{"type": "integer", "minimum": 0, "maximum": records.MaxSafeInteger},
			"items":   obj{"type": "array", "maxItems": records.MaxTags, "items": ref(item)},
		}
	}
	s["TagCatalog"] = object(catalog("TagOption"), "version", "items")
	s["TagCatalogChange"] = object(catalog("TagOptionInput"), "version", "items")
	s["TagCatalogChange"]["description"] = "Complete replacement. Omitted tags disappear from the list. Stored keys remain on records and resolve again when the same key is recreated."
	// POST identifies the same saved card or server-side draft as a candidate query.
	source := maps.Clone(s["QuerySource"]["properties"].(obj))
	source["label"] = label
	source["locale"] = obj{"type": "string", "enum": []string{"ru", "en"}, "description": "Also store the submitted label as the new option’s translation in this language."}
	s["CreateTag"] = object(source, "object", "id", "label")
	field := maps.Clone(source)
	field["field"] = obj{"type": "string", "minLength": 1}
	field["label"] = obj{"type": "string", "minLength": 1, "maxLength": fieldtypes.MaxOptionLabel}
	s["CreateOption"] = object(field, "object", "id", "field", "label")
	s["CreatedOption"] = object(obj{"key": key, "catalogId": ref("RecordId"), "revision": obj{"type": "string"}, "options": s["OptionCatalog"]["properties"].(obj)["options"]}, "key", "catalogId", "revision", "options")
	selected := catalog("TagOption")
	selected["key"] = key
	s["CreatedTag"] = object(selected, "version", "items", "key")
}
