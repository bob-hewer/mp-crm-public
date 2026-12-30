package main

import (
	"maps"

	"mpcrm/internal/core/records"
)

const transferPath = "/admin/imports/legacy/"
const configurationPath = "/admin/configuration/"

func transferEndpoints() []endpoint {
	return []endpoint{
		{"GET", configurationPath + "history", "List this administrator's configuration transfers, newest first", "200", ""},
		{"POST", configurationPath + "export", "Export selected definitions and records as a portable configuration", "200", "ConfigurationExport"},
		{"POST", configurationPath + "preview", "Inspect dependencies, duplicates and conflicts without applying changes", "200", "ConfigurationPreview"},
		{"POST", configurationPath + "apply", "Apply the confirmed configuration and record selection atomically", "200", "ConfigurationApply"},
		{"POST", transferPath + "sections", "List selectable v1 section names without compiling definitions", "200", "LegacyArchive"},
		{"POST", transferPath + "preview", "Check an MP_CRM v1 ZIP against current objects and record identities", "200", "LegacyArchive"},
		{"POST", transferPath + "apply", "Import reviewed objects, records and relations in one SQL transaction", "200", "LegacyArchive"},
	}
}

func transferSchemas() map[string]obj {
	list := obj{"type": "array", "items": obj{"type": "string"}}
	schemas := map[string]obj{
		"LegacySections": {"type": "object", "required": []string{"selected", "unsupported"}, "properties": obj{"restoreAvailable": obj{"type": "boolean"}, "selected": list, "unsupported": list}},
		"LegacyArchive":  {"type": "string", "format": "binary", "description": "MP_CRM v1 ZIP, up to 128 MiB compressed and 512 MiB expanded."},
		"LegacyConflict": {
			"type": "object", "additionalProperties": false, "required": []string{"error"},
			"properties": obj{"error": obj{"type": "string", "enum": []string{
				"import_conflict", "restore_already_applied", "restore_not_empty", "restore_task_trash", "restore_preview_stale", "restore_conflict",
			}}},
		},
		"LegacyWarningLocation": {
			"type": "object", "additionalProperties": false,
			"description": "Distinct configuration keys and affected Kanban record identifiers. Locations exclude free-form values, labels and expressions.",
			"properties": obj{
				"object":        obj{"type": "string", "maxLength": 128},
				"field":         obj{"type": "string", "maxLength": 160},
				"section":       obj{"type": "string", "maxLength": 160},
				"setting":       obj{"type": "string", "maxLength": 160},
				"role":          obj{"type": "string", "maxLength": 128},
				"recordId":      ref("RecordId"),
				"savedColumn":   obj{"type": "string", "maxLength": 65, "description": "Previous position column, u for empty or v: followed by a key."},
				"currentColumn": obj{"type": "string", "maxLength": 65, "description": "Current source column, u for empty or v: followed by a key."},
				"tab":           obj{"type": "integer", "minimum": 1, "maximum": 50, "description": "One-based tab index in the source dashboard."},
				"widget":        obj{"type": "integer", "minimum": 1, "maximum": 100, "description": "One-based widget index within the source tab."},
			},
		},
		"LegacyWarningDetail": {
			"type": "object", "additionalProperties": false, "required": []string{"code", "count"},
			"properties": obj{
				"code":     obj{"type": "string"},
				"count":    obj{"type": "integer", "minimum": 1, "description": "Occurrences during this conversion. A single record or placement may contribute more than once."},
				"examples": obj{"type": "array", "uniqueItems": true, "items": ref("LegacyWarningLocation")},
			},
		},
		"LegacyReview": {
			"type": "object", "additionalProperties": false, "required": []string{"digest", "revision", "objects", "records", "selected", "unsupported"},
			"properties": obj{
				"catalogs": list, "warnings": list, "warningDetails": obj{"type": "array", "items": ref("LegacyWarningDetail")},
				"digest": obj{"type": "string"}, "revision": obj{"type": "string"}, "objects": list, "records": obj{"type": "integer"}, "selected": list, "unsupported": list,
			},
		},
	}
	configurationSchemas(schemas)
	return schemas
}

func configurationSchemas(s map[string]obj) {
	object := func(props obj, required ...string) obj {
		out := obj{"type": "object", "properties": props, "additionalProperties": false}
		if len(required) > 0 {
			out["required"] = required
		}
		return out
	}
	list := func(item obj) obj { return obj{"type": "array", "items": item} }
	selection := func(item obj) obj {
		return obj{"type": "array", "items": item, "uniqueItems": true, "maxItems": records.MaxRequestRecords}
	}
	dictionary := func(key, value obj) obj {
		return obj{"type": "object", "propertyNames": key, "additionalProperties": value}
	}
	id, key := ref("RecordId"), obj{"type": "string", "pattern": "^[A-Z][A-Za-z0-9]{0,127}$"}
	digest := obj{"type": "string", "pattern": "^[a-f0-9]{64}$"}
	ids := selection(id)
	ids["minItems"] = 1
	count := obj{"type": "integer", "minimum": 0}
	timestamp := obj{"type": "string", "format": "date-time"}
	s["TransferOperation"] = object(obj{
		"id": id, "kind": obj{"type": "string", "enum": []string{"import", "export", "legacy", "restore"}},
		"state":     obj{"type": "string", "enum": []string{"running", "succeeded", "failed", "unknown"}},
		"startedAt": timestamp, "finishedAt": timestamp, "objects": count, "catalogs": count, "records": count,
		"warnings": count, "error": obj{"type": "string", "description": "Public failure code, without record or validation details."},
	}, "id", "kind", "state", "startedAt", "objects", "catalogs", "records", "warnings")
	s["ConfigurationExport"] = object(obj{"objects": selection(key), "records": dictionary(key, ids),
		"sourceOnly": obj{"const": true, "description": "Read one complete definition in the object editor without recording an export."}})
	s["ConfigurationExport"]["if"] = obj{"required": []string{"sourceOnly"}}
	s["ConfigurationExport"]["then"] = obj{"required": []string{"objects"}, "properties": obj{"objects": obj{"minItems": 1, "maxItems": 1}, "records": false}}
	s["ConfigurationExport"]["description"] = "Select at least one definition or record. Up to 200 record UUIDs in total. The request is limited to 1 MiB."
	s["ConfigurationExport"]["minProperties"] = 1
	s["ConfigurationRow"] = object(obj{"object": key, "id": id, "values": obj{"type": "object"}}, "object", "id", "values")
	definitions := dictionary(key, obj{"type": "object"})
	definitions["maxProperties"] = records.MaxRequestRecords
	s["ConfigurationPackage"] = object(obj{
		"format": obj{"const": "mpcrm.configuration"}, "version": obj{"const": 1},
		"catalogs": dictionary(id, ref("OptionCatalog")), "objects": definitions, "records": obj{"type": "array", "maxItems": records.MaxRequestRecords, "items": ref("ConfigurationRow")},
	}, "format", "version", "objects", "records")
	s["ConfigurationPackage"]["description"] = "Portable logical definitions and writable record values, up to 16 MiB."
	preview := obj{
		"package": ref("ConfigurationPackage"), "objects": selection(key), "records": selection(id), "keepExisting": selection(key),
		"replacements": dictionary(id, id), "decisions": dictionary(id, obj{"oneOf": []any{id, obj{"const": "create"}}}),
	}
	s["ConfigurationPreview"] = object(preview, "package")
	s["ConfigurationPreview"]["description"] = "Omit both selectors to inspect all entries. With either selector, only explicit entries are selected. keepExisting preserves local settings for named objects. Map external IDs in replacements and source IDs to a matching UUID or create in decisions. Allow up to 1 MiB in addition to the package."
	apply := maps.Clone(preview)
	apply["digest"] = digest
	s["ConfigurationApply"] = object(apply, "package", "digest")
	s["ConfigurationApply"]["description"] = "Repeat the reviewed package, selection and mappings with the confirmation digest from a conflict-free preview."
	s["ConfigurationConflict"] = object(obj{
		"object": obj{"type": "string", "description": "Object key, or an empty string for a package-wide dependency."},
		"path":   obj{"type": "string"}, "code": obj{"type": "string"},
	}, "object", "code")
	s["ConfigurationMatch"] = object(obj{
		"id": id, "version": obj{"type": "integer", "minimum": 0, "description": "Zero denotes another record in the incoming package."},
		"fields": obj{"type": "array", "items": obj{"type": "string"}, "description": "An empty list indicates a matching UUID."},
		"unique": obj{"type": "boolean"}, "groupId": ref("IndexGroupId"),
	}, "id", "version", "fields", "unique")
	s["ConfigurationReview"] = object(obj{
		"revision": digest, "digest": digest, "objects": list(key), "catalogs": list(id), "records": obj{"type": "integer", "minimum": 0},
		"creationChanges": list(object(obj{"object": key, "field": obj{"type": "string"}, "targets": list(key)}, "object", "field", "targets")),
		"dependencies":    dictionary(key, list(key)), "external": dictionary(id, key),
		"matches": dictionary(id, list(ref("ConfigurationMatch"))), "conflicts": list(ref("ConfigurationConflict")),
	}, "revision", "objects", "dependencies", "external", "records", "matches", "conflicts")
	s["ConfigurationReview"]["description"] = "Only a successful preview without conflicts supplies a confirmation digest. Applying returns the accepted revision."
}

func transferParameters(r endpoint, params []any, success, responses obj) []any {
	if r.path == configurationPath+"history" {
		success["content"] = jsonContent(obj{"type": "array", "items": ref("TransferOperation")})
		for _, code := range []string{"400", "401", "403", "503"} {
			responses[code] = webError(code)
		}
		return append(params, obj{"name": "limit", "in": "query", "schema": obj{"type": "integer", "minimum": 1, "maximum": 100, "default": 50}},
			obj{"name": "offset", "in": "query", "schema": obj{"type": "integer", "minimum": 0, "maximum": 1000000, "default": 0}})
	}
	switch r.body {
	case "ConfigurationExport":
		success["content"] = jsonContent(ref("ConfigurationPackage"))
	case "ConfigurationPreview", "ConfigurationApply":
		success["content"] = jsonContent(ref("ConfigurationReview"))
	case "LegacyArchive":
		success["content"] = jsonContent(ref("LegacyReview"))
	default:
		return params
	}
	for _, code := range []string{"400", "401", "403", "409", "413", "415", "503"} {
		responses[code] = webError(code)
	}
	if r.body != "LegacyArchive" {
		return params
	}
	if r.path == transferPath+"sections" {
		success["content"] = jsonContent(ref("LegacySections"))
		return params
	}
	responses["409"] = obj{
		"description": "Selective imports return import_conflict. A full restore distinguishes a completed migration, an occupied destination, tasks in the trash as the sole blocker, a stale preview and other data conflicts.",
		"content":     jsonContent(ref("LegacyConflict")),
	}
	values := obj{"type": "array", "items": obj{"type": "string"}}
	params = append(params, obj{"name": "restore", "in": "query", "description": "Transfer the complete system to a fresh installation. Cannot be combined with section or replace.", "schema": obj{"type": "boolean", "enum": []bool{true}}}, obj{"name": "section", "in": "query", "description": "Repeat for each entity:name or records:name section. Explicit selection is required to apply when unsupported sections are present.", "schema": values}, obj{"name": "replace", "in": "query", "description": "Repeat sourceUUID:targetUUID for external references.", "schema": values})
	if r.path == transferPath+"apply" {
		params = append(params, obj{"name": "digest", "in": "query", "required": true, "description": "From preview of the same archive, version, actor, selection and mappings.", "schema": obj{"type": "string", "pattern": "^[a-f0-9]{64}$"}})
	}
	return params
}
