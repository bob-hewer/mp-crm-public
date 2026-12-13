package main

const transferPath = "/admin/imports/legacy/"

func transferEndpoints() []endpoint {
	return []endpoint{
		{"POST", transferPath + "sections", "List selectable v1 section names without compiling definitions", "200", "LegacyArchive"},
		{"POST", transferPath + "preview", "Check an MP_CRM v1 ZIP against current objects and record identities", "200", "LegacyArchive"},
		{"POST", transferPath + "apply", "Import reviewed objects, records and relations in one SQL transaction", "200", "LegacyArchive"},
	}
}

func transferSchemas() map[string]obj {
	list := obj{"type": "array", "items": obj{"type": "string"}}
	return map[string]obj{
		"LegacySections": {"type": "object", "required": []string{"selected", "unsupported"}, "properties": obj{"selected": list, "unsupported": list}},
		"LegacyArchive":  {"type": "string", "format": "binary", "description": "MP_CRM v1 ZIP, up to 128 MiB compressed and 512 MiB expanded."},
		"LegacyReview":   {"type": "object", "additionalProperties": false, "required": []string{"digest", "revision", "objects", "records", "selected", "unsupported"}, "properties": obj{"digest": obj{"type": "string"}, "revision": obj{"type": "string"}, "objects": list, "records": obj{"type": "integer"}, "selected": list, "unsupported": list}},
	}
}

func transferParameters(r endpoint, params []any, success, responses obj) []any {
	if r.body != "LegacyArchive" {
		return params
	}
	success["content"] = jsonContent(ref("LegacyReview"))
	for _, code := range []string{"400", "401", "403", "409", "413", "415", "503"} {
		responses[code] = webError(code)
	}
	if r.path == transferPath+"sections" {
		success["content"] = jsonContent(ref("LegacySections"))
		return params
	}
	values := obj{"type": "array", "items": obj{"type": "string"}}
	params = append(params, obj{"name": "section", "in": "query", "description": "Repeat for each entity:name or records:name section. Explicit selection is required to apply when unsupported sections are present.", "schema": values}, obj{"name": "replace", "in": "query", "description": "Repeat sourceUUID:targetUUID for external references.", "schema": values})
	if r.path == transferPath+"apply" {
		params = append(params, obj{"name": "digest", "in": "query", "required": true, "description": "From preview of the same archive, version, actor, selection and mappings.", "schema": obj{"type": "string", "pattern": "^[a-f0-9]{64}$"}})
	}
	return params
}
