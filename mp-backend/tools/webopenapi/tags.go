package main

import (
	"maps"
	"math"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/records"
)

func extendTagSchemas(s map[string]obj) {
	object := func(properties obj, required ...string) obj {
		return obj{"type": "object", "properties": properties, "required": required, "additionalProperties": false}
	}
	key := ref("OptionKey")
	// Browser tag searches use the internal key. Ungrouped results retain cursor pagination.
	search := maps.Clone(s["PublicTagSearch"]["properties"].(obj))
	search["tag"] = key
	search["cursor"] = obj{"type": "string", "minLength": 1, "description": "Continue a previous exact tag search with the same tag and image options."}
	s["TagSearch"] = object(search, "tag")
	fields := maps.Clone(s["RecordSearch"]["properties"].(obj))
	fields["tag"] = key
	fields["phone"] = obj{"type": "string", "pattern": "^[+][1-9][0-9]{1,14}$", "description": "International form of a national phone query interpreted with the workspace region. Applies only to phone values."}
	fields["group"] = obj{"type": "string", "enum": []string{"all", "records", "tasks"}, "description": "Request exact counts and a page of combined suggestions, non-task records or tasks."}
	fields["object"] = obj{"type": "string", "pattern": "^[A-Z][A-Za-z0-9]{0,127}$", "not": obj{"const": "Task"}}
	fields["offset"] = obj{"type": "integer", "minimum": 0, "maximum": math.MaxInt32, "default": 0}
	grouped := object(fields, "group")
	grouped["oneOf"] = []any{obj{"required": []string{"search"}}, obj{"required": []string{"tag"}}}
	grouped["dependentRequired"] = obj{"phone": []string{"search"}}
	grouped["dependentSchemas"] = obj{"object": obj{"properties": obj{"group": obj{"const": "records"}}}}
	s["GroupedSearch"] = grouped
	snapshot := object(obj{
		"search": fields["search"], "phone": fields["phone"], "tag": key,
		"group": obj{"const": "snapshot"}, "includeAvatar": obj{"const": false}, "includeCover": obj{"const": false},
	}, "group", "includeAvatar")
	snapshot["oneOf"] = grouped["oneOf"]
	snapshot["dependentRequired"] = grouped["dependentRequired"]
	s["SearchSnapshotRequest"] = snapshot
	count := obj{"type": "integer", "minimum": 0}
	page := s["SearchPage"]["properties"].(obj)
	hit := page["items"].(obj)["items"].(obj)["properties"].(obj)
	text := obj{"type": "string"}
	hit["snippet"] = object(obj{"before": text, "match": text, "after": text}, "before", "match", "after")
	page["totals"] = object(obj{"records": count, "tasks": count}, "records", "tasks")
	s["SearchSnapshot"] = object(obj{
		"items": obj{"type": "array", "items": page["items"].(obj)["items"]}, "totals": page["totals"],
	}, "items", "totals")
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
