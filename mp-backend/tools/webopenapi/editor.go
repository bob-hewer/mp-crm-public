package main

import "maps"

const layoutPath = "/records/{object}/layouts/{key}"
const relationEditPath = "/records/{object}/{id}/relations/{field}"
const shareViewPath = "/records/{object}/views/{id}/share"

func editorEndpoints() []endpoint {
	return []endpoint{
		{"POST", shareViewPath, "Send an independent copy of a personal view to another active user", "204", "ShareView"},
		{"GET", "/admin/metadata/catalogs", "Read option catalogs and the publication revision", "200", ""},
		{"GET", "/admin/metadata/localization", "Read object and field captions for translation", "200", ""},
		{"PUT", "/admin/metadata/localization", "Save translations without exporting the object source", "200", "TranslationChange"},
		{"PUT", "/admin/metadata/catalogs", "Publish a standalone option catalog at the observed metadata revision", "200", "CatalogChange"},
		{"POST", "/admin/metadata/preview", "Compile an object batch and inspect protected manager views before publication", "200", "PreviewDefinitions"},
		{"GET", layoutPath, "Read a shared layout and its authorized field dependencies", "200", ""},
		{"PUT", layoutPath, "Publish a layout against the displayed layout version and catalog revision", "200", "EditorLayout"},
		{"DELETE", layoutPath, "Remove one version of a layout", "204", ""},
		{"POST", "/records/{object}/{id}/validate", "Check a proposed update without saving", "200", "ValidateRecord"},
		{"POST", "/records/{object}/drafts/{id}/validate", "Check edits to a private draft without changing its revision", "200", "CheckDraft"},
		{"POST", relationEditPath + "/validate", "Check additions and removals together without changing membership", "200", "MembershipDelta"},
		{"POST", relationEditPath + "/delta", "Apply additions and removals atomically", "200", "MembershipDelta"},
	}
}

func editorHeaders() obj {
	return obj{"ETag": obj{"description": "Validator for this actor and projection.", "schema": obj{"type": "string"}}}
}

func editorCache(params []any, responses obj) []any {
	responses["304"] = obj{"description": "The authorized projection is unchanged. Reuse the cached response for this actor.", "headers": editorHeaders()}
	return append(params, obj{"name": "If-None-Match", "in": "header", "schema": obj{"type": "string"}})
}

func editorParameters(r endpoint, params []any, success, responses obj) []any {
	switch r.path {
	case shareViewPath:
		params = []any{obj{"$ref": "#/components/parameters/ObjectKey"}, obj{"$ref": "#/components/parameters/RecordID"}}
	case "/admin/metadata":
		if r.method == "GET" {
			success["content"] = jsonContent(ref("MetadataManager"))
		}
		return params
	case "/admin/metadata/catalogs", "/admin/metadata/localization":
		if r.method == "GET" {
			success["content"] = jsonContent(ref("MetadataManager"))
			break
		}
		success["content"] = jsonContent(obj{"type": "object", "properties": obj{"revision": obj{"type": "string"}}, "required": []string{"revision"}})
	case "/admin/metadata/preview":
		success["content"] = jsonContent(ref("MetadataPreview"))
	case layoutPath:
		switch r.method {
		case "GET":
			params = editorCache(params, responses)
			success["headers"] = editorHeaders()
			success["content"] = jsonContent(ref("EditorPage"))
		case "PUT":
			success["content"] = jsonContent(ref("EditorLayout"))
		case "DELETE":
			params = append(params, obj{"in": "query", "name": "version", "required": true, "schema": obj{"type": "integer", "minimum": 1}})
		}
	case relationEditPath + "/delta":
		params = append(params, obj{"name": "Idempotency-Key", "in": "header", "schema": obj{"type": "string"}})
		success["content"] = jsonContent(ref("Record"))
	case "/records/{object}/{id}/validate", "/records/{object}/drafts/{id}/validate", relationEditPath + "/validate":
		success["content"] = jsonContent(ref("ValidationResult"))
	default:
		return params
	}
	for _, code := range []string{"400", "401", "403", "404", "409", "413", "415", "503"} {
		responses[code] = webError(code)
	}
	return params
}

func extendEditorSchemas(s map[string]obj) {
	object := func(properties obj, required ...string) obj {
		return obj{"type": "object", "properties": properties, "required": required, "additionalProperties": false}
	}
	// POST /validate uses the editor inputs but rejects task-only PATCH options.
	update := s["UpdateRecord"]["properties"].(obj)
	s["ValidateRecord"] = object(obj{
		"version": update["version"], "values": update["values"], "related": update["related"],
	}, "version", "values")
	integer := obj{"type": "integer"}
	for _, schema := range []string{"ViewSpec", "ReplaceView", "SavedView"} {
		properties := s[schema]["properties"].(obj)
		properties["display"] = obj{"type": "object", "description": "Browser tab display settings. Excludes smart filters, personal references and temporary criteria."}
		properties["builtin"] = obj{"type": "string", "description": "Immutable personal filter for an automatic tab. Omit sort, columns, display, taskBoard and smartFilter."}
		properties["taskBoard"] = obj{"type": "string", "description": "Immutable Task board display binding. A board UUID or task:boards: followed by a task scope."}
	}
	s["ViewList"]["properties"].(obj)["unavailable"] = obj{
		"type": "array", "items": obj{"type": "string"},
		"description": "Readable automatic tab or task board keys whose saved definition cannot be used. Do not load these tabs without criteria.",
	}
	s["ShareView"] = object(obj{"version": ref("RecordVersion"), "recipientId": ref("RecordId")}, "version", "recipientId")
	text := obj{"type": "string"}
	captions := obj{"type": "object", "additionalProperties": false, "properties": obj{
		"label": text, "pluralLabel": text, "fields": obj{"type": "object", "additionalProperties": text},
	}}
	labels := obj{"type": "object", "additionalProperties": false, "properties": obj{"en": captions, "ru": captions}}
	messages := obj{"type": "object", "additionalProperties": text}
	s["TranslationChange"] = obj{"oneOf": []obj{
		object(obj{"revision": text, "object": text, "translations": labels}, "revision", "object", "translations"),
		object(obj{"revision": text, "objects": obj{"type": "object", "additionalProperties": labels}, "locale": obj{"type": "string", "enum": []string{"en", "ru"}}, "messages": messages}, "revision", "objects", "locale", "messages"),
	}}
	s["PreviewDefinitions"] = object(obj{"catalogOptions": ref("CatalogOptionEdits"), "revision": text, "objects": obj{"type": "object", "additionalProperties": obj{"type": "object"}}}, "revision", "objects")
	boolean := obj{"type": "boolean"}
	s["RecordSchema"]["properties"].(obj)["kanban"] = object(obj{
		"entryRequired": boolean, "exitRequired": boolean, "entryConditions": boolean, "exitConditions": boolean, "entryAutomations": boolean, "exitAutomations": boolean, "transitions": boolean, "manage": boolean,
	}, "entryRequired", "exitRequired", "entryConditions", "exitConditions", "entryAutomations", "exitAutomations", "transitions", "manage")
	// Keep ordinary query and integration filters unchanged. Task column
	// groups may combine ordinary comparisons and per-member predicates,
	// but the member itself accepts only an ordinary Task filter.
	s["TaskColumnCondition"] = obj{"anyOf": []any{
		ref("QueryFilter"),
		object(obj{
			"op":    obj{"const": "exists"},
			"field": obj{"enum": []string{"parentTask", "subtasks"}},
			"args":  obj{"type": "array", "items": ref("QueryFilter"), "minItems": 1, "maxItems": 1},
		}, "op", "field", "args"),
		object(obj{
			"op":   obj{"enum": []string{"and", "or"}},
			"args": obj{"type": "array", "items": ref("TaskColumnCondition"), "minItems": 1},
		}, "op", "args"),
		object(obj{
			"op":   obj{"const": "not"},
			"args": obj{"type": "array", "items": ref("TaskColumnCondition"), "minItems": 1, "maxItems": 1},
		}, "op", "args"),
	}}
	conditions := obj{"type": "array", "items": ref("TaskColumnCondition"), "maxItems": 100}
	targets := obj{"type": "array", "items": obj{"type": "string", "format": "uuid"}, "maxItems": 1000, "uniqueItems": true}
	bindings := obj{"type": "array", "maxItems": 30, "items": object(obj{
		"key":   obj{"type": "string", "pattern": "^[a-z][A-Za-z0-9]{0,62}$"},
		"phase": obj{"enum": []string{"before", "after"}},
	}, "key", "phase")}
	requiredFields := obj{"type": "array", "items": text, "maxItems": 200, "uniqueItems": true}
	s["TaskColumnRules"] = obj{"type": "object", "properties": obj{"required": requiredFields, "exitRequired": requiredFields, "entry": conditions, "exit": conditions, "entryAutomations": bindings, "exitAutomations": bindings, "disabledTargets": targets}, "additionalProperties": false,
		"description": "TaskStage administrator settings for enabled conditions, required fields and workflow bindings on Task and excluded destination column IDs on the same board. Omit unchanged properties. An empty list clears one property."}
	for _, name := range []string{"CreateRecord", "UpdateRecord", "Record"} {
		s[name]["properties"].(obj)["columnRules"] = ref("TaskColumnRules")
	}
	array := func(items obj) obj { return obj{"type": "array", "items": items} }
	properties := array(object(obj{
		"path": text, "kind": text, "editable": boolean, "value": obj{}, "declaration": obj{"type": "object"},
	}, "path", "kind", "editable"))
	fields := array(object(obj{
		"key": text, "open": boolean, "properties": properties, "program": obj{"type": "object"},
		"scopeTarget":     obj{"type": "string", "enum": []string{"User", "Group"}},
		"calculationKind": obj{"type": "string", "description": "Scalar calculation input available at this field key when its settings are closed."},
		"attributes":      array(object(obj{"key": text, "role": text, "open": boolean, "kind": text, "storage": text}, "key", "role", "open")),
	}, "key", "open"))
	s["ManagerObject"] = object(obj{
		"key": text, "open": boolean, "addFields": boolean, "addRelations": boolean, "fields": fields, "properties": properties,
		"instance":       obj{"type": "boolean", "description": "True for an installation-defined object. Factory objects retain their origin even with local overrides."},
		"overrideSource": obj{"type": "object", "description": "Administrator-only editable installation overrides of an open factory object on GET. Use this document for replacement writes. Factory definitions are excluded."},
	}, "key", "instance", "open", "addFields", "addRelations")
	objects := array(ref("ManagerObject"))
	catalogName := obj{"type": "string", "minLength": 1, "maxLength": 128}
	catalogKey := obj{"type": "string", "pattern": "^[a-z][a-zA-Z0-9_]{0,127}$"}
	catalogNames := obj{"type": "object", "properties": obj{"ru": catalogName, "en": catalogName}, "additionalProperties": false}
	options := obj{"type": "array", "maxItems": 1000, "items": ref("RecordOption"), "description": "Option labels are limited to 120 characters."}
	s["CatalogOptionEdits"] = obj{"type": "object", "minProperties": 1, "propertyNames": ref("RecordId"), "additionalProperties": options, "description": "Replacement options for existing catalogs referenced by the submitted fields. Published together with the objects at the same revision."}
	catalog := obj{"key": catalogKey, "name": catalogName, "names": catalogNames, "options": options}
	s["OptionCatalog"] = object(catalog, "name", "options")
	view := maps.Clone(catalog)
	view["multiUse"] = obj{"type": "boolean", "readOnly": true, "description": "More than one field uses this catalog, including hidden fields."}
	view["pipelineBound"] = obj{"type": "boolean", "readOnly": true, "description": "A pipeline stage or selector uses this catalog. Record editors cannot add options through any field using it."}
	view["readOnly"] = obj{"type": "boolean", "readOnly": true, "description": "The installation or the current access policy prevents editing these options."}
	view["factoryObject"] = obj{"type": "string", "readOnly": true}
	view["factoryField"] = obj{"type": "string", "readOnly": true}
	s["OptionCatalogView"] = object(view, "name", "options")
	change := maps.Clone(catalog)
	change["revision"], change["id"] = text, ref("RecordId")
	change["key"] = obj{"oneOf": []any{catalogKey, obj{"const": ""}}, "description": "Required on creation. A key can be renamed while the catalog UUID stays fixed. Only a catalog without a key may retain the empty value."}
	s["CatalogChange"] = object(change, "revision", "id", "name", "options")
	field := s["RecordFieldDescription"]["properties"].(obj)
	s["RuleState"]["properties"].(obj)["allowCreateRelation"] = obj{"type": "boolean", "description": "Evaluated local creation switch. Target restrictions and access checks still apply."}
	rules := field["rules"].(obj)["properties"].(obj)
	rules["allowCreateRelation"] = rules["visible"]
	field["previewRules"] = obj{"type": "boolean", "description": "Edits to this field can change server-evaluated presentation rules. Coalesce previews after input settles."}
	field["conditionalCreation"] = obj{"type": "boolean", "description": "Require the evaluated allowCreateRelation flag on the row or draft."}
	field["createTargets"] = obj{"type": "array", "items": text, "description": "Related objects available for creation through this field. An empty array leaves only the existing-record picker."}
	field["allowCreateEditable"] = obj{"type": "boolean", "description": "The current manager can change the field's allowCreateRelation setting."}
	field["componentOnly"] = obj{"type": "boolean", "description": "Display only within its compound field. Use the original key for data, filters and calculations."}
	field["inverseField"] = obj{"type": "string", "description": "Readable opposite field key of a paired relation. Check the target schema and row permissions before displaying the link."}
	settings := field["settings"].(obj)["properties"].(obj)
	settings["allowCreateRelation"] = obj{"type": "boolean"}
	delete(settings, "allowCreate")
	settings["optionSource"] = object(obj{"kind": obj{"const": "catalog"}, "catalogId": ref("RecordId")}, "kind", "catalogId")
	s["MetadataManager"] = object(obj{
		"messageOverrides": obj{"type": "object", "additionalProperties": messages},
		"optionCatalogs":   obj{"type": "object", "propertyNames": ref("RecordId"), "additionalProperties": ref("OptionCatalogView")},
		"revision":         text, "objects": objects, "relationTargets": array(text), "maxHops": integer,
		"fieldTypes": array(object(obj{
			"key": text, "instanceVisible": boolean, "instanceOpen": boolean, "properties": properties, "composition": obj{"type": "object"},
		}, "key", "instanceVisible", "instanceOpen")),
	}, "revision", "objects", "relationTargets", "fieldTypes", "maxHops")
	s["MetadataPreview"] = object(obj{"revision": text, "candidate": text, "objects": objects}, "revision", "candidate", "objects")
	bounds := object(obj{"min": integer, "max": integer}, "min", "max")
	limits := object(obj{"integer": bounds, "duration": bounds, "decimal": object(obj{"maxLength": integer}, "maxLength"), "collection": object(obj{"maxItems": integer}, "maxItems")}, "integer", "duration", "decimal", "collection")
	s["RecordSchema"]["properties"].(obj)["validation"] = object(obj{"version": obj{"const": 1}, "limits": limits}, "version", "limits")
	s["RecordSchema"]["properties"].(obj)["assigneeField"] = obj{"type": "string", "description": "Readable user relation configured as the responsible user for assignment events."}
	s["RecordSchema"]["properties"].(obj)["observeView"] = obj{"type": "boolean", "description": "Signal one view when a saved record card is opened. Do not send on background refresh or prefetch."}
	s["RecordSchema"]["properties"].(obj)["descriptionField"] = obj{"type": "string", "const": "description",
		"description": "Authorized rich_text document for the main card block. Apply field presentation and row visibility when rendering."}
	s["RecordSchema"]["properties"].(obj)["schedule"] = obj{
		"type": "object", "additionalProperties": false, "minProperties": 1,
		"description": "Schedule roles mapped to readable field keys in this projection. Check each component's row visibility and access.",
		"properties":  obj{"start": text, "end": text, "duration": text, "allDay": text, "deadline": text},
	}
	s["RecordSchema"]["properties"].(obj)["taskFieldScopes"] = obj{
		"type": "object", "additionalProperties": text,
		"description": "Display scope by custom Task field. Missing or all applies everywhere. Other values are inbox, list:<UUID>, board:<UUID> or crm:<Object>. The read-only hidden marker replaces an unavailable target. Scope does not grant record or field access.",
	}
	s["RecordSchema"]["properties"].(obj)["views"] = obj{"type": "object", "additionalProperties": false, "properties": obj{
		"historyEnabled": boolean, "priorityEnabled": boolean, "priorityField": text,
		"calendarEnabled": boolean, "scheduleStartField": text, "scheduleEndField": text,
		"scheduleAllDayField": text, "scheduleDurationField": text, "kanbanEnabled": boolean,
		"kanbanField": text, "kanbanColorColumns": boolean, "kanbanCreateInOptions": array(text),
		"kanbanTotalField": text, "kanbanTotalOperation": obj{"type": "string", "enum": []string{"sum", "avg", "min", "max", "count"}},
	}}
	s["EditorLayout"] = object(obj{"version": obj{"type": "integer", "minimum": 0, "description": "Zero creates a new layout."}, "revision": text, "fields": obj{"type": "array", "maxItems": 1000, "uniqueItems": true, "items": text}, "content": obj{"description": "Renderer-owned JSON. Declare all referenced fields in fields. The entire request body is limited to 1 MiB.", "not": obj{"type": "null"}}}, "version", "revision", "fields", "content")
	s["EditorPage"] = object(obj{"layout": ref("EditorLayout"), "schema": ref("RecordSchema")}, "layout", "schema")
	members := obj{"type": "array", "items": object(obj{"object": text, "id": ref("RecordId")}, "object", "id")}
	s["MembershipDelta"] = object(obj{"version": integer, "add": members, "remove": members}, "version")
	draft := s["Draft"]["properties"].(obj)
	draft["relatedRuleStates"] = obj{"type": "array", "items": object(obj{"object": text, "id": ref("RecordId"), "ruleStates": draft["ruleStates"]}, "object", "id", "ruleStates")}
	patch := maps.Clone(s["PatchDraft"]["properties"].(obj))
	patch["final"] = obj{"type": "boolean", "default": false, "description": "Check all requirements for creation. With final=true, values may be omitted to check the stored draft."}
	s["CheckDraft"] = object(patch, "revision")
	s["CheckDraft"]["anyOf"] = []any{obj{"required": []string{"values"}}, obj{"required": []string{"final"}, "properties": obj{"final": obj{"const": true}}}}
	s["ValidationResult"] = object(obj{"schemaRevision": text, "revision": integer, "version": integer, "ruleStates": draft["ruleStates"], "relatedRuleStates": draft["relatedRuleStates"], "preview": draft["preview"], "issues": draft["issues"]}, "schemaRevision")
}
