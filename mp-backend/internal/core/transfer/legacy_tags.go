package transfer

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/utils/jsonutil"
)

// The name tags is reserved regardless of the old field type. Keep a map
// only for additional fields and storage aliases of discarded relationships.
type legacyTags map[string]map[string]string

func legacyTagObject(name string) bool { return name == "Tag" || name == "TaskTag" }

func (tags legacyTags) field(object, key string) bool {
	_, omitted := tags[object][key]
	return key == "tags" || omitted
}

func (tags legacyTags) removeFields(object string, fields map[string]any) {
	maps.DeleteFunc(fields, func(key string, _ any) bool { return tags.field(object, key) })
}

func (tags legacyTags) omit(object, field, alias string) {
	if field == "" || object == "" || legacyTagObject(object) {
		return
	}
	if tags[object] == nil {
		tags[object] = map[string]string{}
	}
	if alias != "" || tags[object][field] == "" {
		tags[object][field] = alias
	}
}

// Use the complete, verified manifest even for a records-only selection.
// The original ZIP checksum remains the confirmation identity.
func (a *Archive) omitLegacyTags() {
	a.tags = legacyTags{}
	for section, raw := range a.sections {
		kind, name, _ := strings.Cut(section, ":")
		if kind == "layout" {
			object, layout, _ := strings.Cut(name, ":")
			if legacyTagObject(object) && metadata.ValidResourceKey(layout) {
				delete(a.sections, section)
			}
			continue
		}
		if legacyTagObject(name) && (kind == "entity" || kind == "records" || kind == "pipeline") {
			delete(a.sections, section)
		}
		if kind != "entity" || !metadata.ValidObjectKey(name) {
			continue
		}
		doc, err := jsonutil.ParseObject(raw)
		if err != nil || doc["key"] != name || doc["formatVersion"] != json.Number("2") {
			continue // The ordinary importer validates selected definitions.
		}
		if _, ok := property(doc, "fields")["tags"]; ok {
			a.tags.omit(name, "tags", "")
		}
		links := property(doc, "relations")
		changed := false
		for alias := range links {
			link := property(links, alias)
			field, target := stringValue(link, "sourceField"), stringValue(link, "target")
			inverse := stringValue(link, "targetField")
			// A polymorphic link can retain its other destinations.
			targets, _ := link["allowedTargets"].([]any)
			kept := slices.DeleteFunc(targets, func(item any) bool {
				key, _ := item.(string)
				return legacyTagObject(key)
			})
			if len(kept) != len(targets) {
				link["allowedTargets"] = kept
				changed = true
			}
			if field == "tags" || inverse == "tags" || legacyTagObject(name) || legacyTagObject(target) || len(targets) > 0 && len(kept) == 0 {
				a.tags.omit(name, field, alias)
				a.tags.omit(target, inverse, "")
			}
		}
		if changed && !legacyTagObject(name) {
			a.sections[section] = entityJSON(doc)
		}
	}
	// A declared inverse can belong to a section earlier in the archive.
	for object, fields := range a.tags {
		section := "entity:" + object
		doc, err := sectionRows(a.sections, section)
		if err != nil || a.sections[section] == nil {
			continue
		}
		for field, alias := range fields {
			delete(property(doc, "fields"), field)
			if alias != "" {
				delete(property(doc, "relations"), alias)
			}
		}
		if a.tags.field(object, stringValue(doc, "titleField")) && property(doc, "fields")["name"] != nil {
			doc["titleField"] = "name"
		}
		if indexes, ok := doc["indexes"].([]any); ok {
			doc["indexes"] = slices.DeleteFunc(indexes, func(raw any) bool {
				index, _ := raw.(map[string]any)
				keys, _ := index["fields"].([]any)
				for _, item := range keys {
					if key, ok := item.(string); ok && a.tags.field(object, key) {
						return true
					}
				}
				return false
			})
		}
		a.sections[section] = entityJSON(doc)
	}
}

func (tags legacyTags) removeBindings(object string, row map[string]any) {
	values, links := property(row, "values"), property(row, "relations")
	delete(links, "tags")
	delete(values, "tags")
	for field, alias := range tags[object] {
		delete(values, field)
		if alias != "" {
			delete(links, alias)
		}
	}
	for alias, raw := range links {
		if items, ok := raw.([]any); ok {
			links[alias] = slices.DeleteFunc(items, func(item any) bool {
				edge, _ := item.(map[string]any)
				return legacyTagObject(stringValue(edge, "target_object_id"))
			})
		}
	}
}

// Keep unrelated changes in a mixed feed entry. Only declared keys identify
// tag bindings. Captions, free text and other fields may contain the same IDs.
func (tags legacyTags) omitSupplement(section, key string, row map[string]any) bool {
	table, _, _ := strings.Cut(key, "/")
	switch section {
	case "settings":
		if table == "mp_field_retirement" {
			object := stringValue(row, "object_key")
			return legacyTagObject(object) || tags.field(object, stringValue(row, "field_key"))
		}
	case "collaboration":
		if table == "mp_crm_task_root" {
			return legacyTagObject(stringValue(row, "object_key"))
		}
		object := stringValue(row, "object_id")
		if legacyTagObject(object) {
			return true
		}
		if table == "mp_record_feed" {
			tags.removeFields(object, property(row, "changes"))
		}
	}
	return false
}

func (tags legacyTags) omitMetadata(sections map[string][]byte) error {
	if sections["counters"] != nil {
		counters, err := sectionRows(sections, "counters")
		if err != nil {
			return SectionError("legacy_counter")
		}
		for object := range counters {
			if legacyTagObject(object) {
				delete(counters, object)
				continue
			}
			tags.removeFields(object, property(counters, object))
		}
		sections["counters"] = entityJSON(counters)
	}
	if sections["translations"] == nil {
		return nil
	}
	rows, err := sectionRows(sections, "translations")
	if err != nil {
		return SectionError("legacy_translation")
	}
	for _, row := range rows {
		entities := property(row, "entities")
		for object, entry := range entities {
			if legacyTagObject(object) {
				delete(entities, object)
				continue
			}
			tags.removeFields(object, property(entry, "fields"))
		}
	}
	sections["translations"] = entityJSON(rows)
	return nil
}
