package v1

import (
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

func schemaRef(name string) apiMap { return apiMap{"$ref": "#/components/schemas/" + name} }

func nullable(schema apiMap) apiMap {
	return apiMap{"anyOf": []any{schema, apiMap{"type": "null"}}}
}

func scalarSchema(kind string, write bool) apiMap {
	switch kind {
	case "text":
		return apiMap{"type": "string"}
	case "date", "uuid":
		return apiMap{"type": "string", "format": kind}
	case "datetime":
		return apiMap{"type": "string", "format": "date-time"}
	case "integer":
		return apiMap{"type": "integer", "minimum": -records.MaxSafeInteger, "maximum": records.MaxSafeInteger}
	case "decimal":
		if write {
			return apiMap{"type": []string{"string", "number"}}
		}
		return apiMap{"type": "string"}
	case "boolean":
		return apiMap{"type": "boolean"}
	default:
		return apiMap{}
	}
}

// Use wire attribute keys for singular fields. Collection items use role
// names and keep the compound shape when only one attribute is readable.
func recordProperties(o integrations.Object, action string) apiMap {
	out := apiMap{}
	write := action != "read"
	if !write && o.ServiceValues {
		out["_service"] = apiMap{
			"type": "object", "readOnly": true, "description": "Workflow values explicitly published for detail reads, subject to the record and field grants.",
			"additionalProperties": apiMap{"type": []string{"string", "integer", "boolean", "null"}},
		}
	}
	for key, f := range o.Fields {
		if action == "restore" && (!f.Update || f.Relation != "") {
			continue
		}
		if action == "create" && !f.Create || action == "update" && !f.Update || action == "relation" && (f.Relation == "" || !f.Update) {
			continue
		}
		describe := func(value apiMap) apiMap {
			value["x-mpcrm-field"] = key
			value["x-mpcrm-type"] = f.Type
			if !write && !f.Create && !f.Update {
				value["readOnly"] = true
			}
			if f.Relation != "" && len(f.Targets) > 0 {
				value["x-mpcrm-targets"] = f.Targets
			}
			return value
		}
		if key == "tags" && f.Type == "multi_enum" {
			value := apiMap{"type": "array", "maxItems": records.MaxTags, "items": schemaRef("PublicTagName")}
			if write {
				value = apiMap{
					"oneOf":       []any{schemaRef("PublicTagName"), value, apiMap{"type": "null"}},
					"description": "Replace the selection with one name or an array of names. Matching ignores case and accepts translations. A successful write creates missing tags. Send [] or null to clear.",
				}
			}
			out[key] = describe(value)
			continue
		}
		members := apiMap{}
		for _, attr := range f.Attributes {
			role := attr.Role
			value := scalarSchema(attr.Kind, write)
			switch {
			case f.Type == "rich_text":
				value = schemaRef("Document")
			case f.Type == "image":
				value = schemaRef("ImageValue")
			case f.Relation != "":
				switch role {
				case "name":
					if write {
						continue
					}
					value = apiMap{"type": "string", "readOnly": true}
					if f.Multiple {
						value["type"] = []string{"string", "null"}
					}
				case "id":
					value = schemaRef("RecordId")
				case "type":
					role = "parentType"
					value = apiMap{"type": "string", "enum": f.Targets}
				}
			}
			if f.Multiple {
				members[role] = value
			} else {
				property := describe(nullable(value))
				if value["readOnly"] == true {
					property["readOnly"] = true
				}
				out[attr.Key] = property
			}
		}
		if f.Multiple && len(members) > 0 {
			var item any
			if f.Compound {
				tuple := apiMap{"type": "object", "properties": members, "additionalProperties": false}
				if write {
					tuple["required"] = slices.Sorted(maps.Keys(members))
				} else if f.Relation != "" {
					members["canOpen"] = apiMap{"type": "boolean", "readOnly": true}
					members["avatar"] = schemaRef("ImageVariant")
					members["cover"] = schemaRef("ImageVariant")
					tuple["required"] = []string{"canOpen"}
				}
				item = tuple
			} else {
				item = members[f.Attributes[0].Role]
			}
			array := apiMap{"type": "array", "items": item}
			if write {
				array = nullable(array)
			}
			out[key] = describe(array)
		}
	}
	return out
}

func objectSchema(template apiMap) (apiMap, apiMap) {
	schema := maps.Clone(template)
	props := maps.Clone(template["properties"].(apiMap))
	schema["properties"] = props
	return schema, props
}

// Only the reserved tags field uses names as option keys in v1. Ordinary
// choices retain the OptionKey constraints, including on related fields.
func bindTagSchemas(schemas apiMap) {
	option, properties := objectSchema(schemas["PublicTag"].(apiMap))
	properties["key"] = schemaRef("PublicTagName")
	option["required"] = append(slices.Clone(option["required"].([]any)), "key")
	option["description"] = "The key equals the label. Use this name in record values and filters."

	field, props := objectSchema(schemas["RecordFieldDescription"].(apiMap))
	settings, constraints := objectSchema(props["settings"].(apiMap))
	constraints["options"] = apiMap{"type": "array", "maxItems": records.MaxTags, "items": option}
	props["settings"] = settings
	props["type"] = apiMap{"const": "multi_enum"}
	schemas["PublicTagField"] = field

	record := schemas["RecordSchema"].(apiMap)["properties"].(apiMap)
	record["tagField"].(apiMap)["description"] = "System field holding shared tag names. Its option keys equal their labels."
	record["fields"].(apiMap)["properties"] = apiMap{"tags": schemaRef("PublicTagField")}
	related := record["relatedFields"].(apiMap)
	readonly := maps.Clone(related["additionalProperties"].(apiMap))
	readonly["$ref"] = "#/components/schemas/PublicTagField"
	related["patternProperties"] = apiMap{`\.tags$`: readonly}

	filter := schemas["QueryFilter"].(apiMap)
	filter["description"] = filter["description"].(string) + " For the system tags field use contains or notContains with a tag name."
	values := schemas["RecordValues"].(apiMap)
	values["description"] = values["description"].(string) + " System tags are returned as an array of names."
}

func addRecordSchemas(schemas apiMap, o integrations.Object) {
	suffix := "_" + o.Object
	for _, action := range []string{"read", "create", "update"} {
		if !slices.Contains(o.Actions, action) {
			continue
		}
		schemaName := map[string]string{"read": "Record", "create": "CreateRecord", "update": "UpdateRecord"}[action]
		schema, props := objectSchema(schemas[schemaName].(apiMap))
		valuesName := schemaName + "Values" + suffix
		schemas[valuesName] = apiMap{"type": "object", "properties": recordProperties(o, action), "additionalProperties": false}
		props["values"] = schemaRef(valuesName)
		if o.Object == "Task" && action != "read" {
			props["bookingBacklog"] = apiMap{
				"type":        "boolean",
				"description": "After task_booking_busy, resubmit with true to save the desired interval without an automatic reservation. Existing bookings cannot be replaced this way.",
			}
		}
		if action == "update" && o.Object == "Task" && o.Fields["assignee"].Update {
			props["rebook"] = apiMap{"type": "object", "additionalProperties": false, "required": []string{"booking", "performer"},
				"description": "Confirm a synchronized assignee change after task_rebook. Supply the current reservation and the new person's role.",
				"properties":  apiMap{"booking": schemaRef("VersionedID"), "performer": schemaRef("VersionedID")}}
		}
		if action == "update" && o.Object == "TaskList" &&
			(o.Fields["members"].Update || o.Fields["sharingEnabled"].Update || o.Fields["private"].Update) {
			props["assignmentResolution"] = apiMap{
				"type": "object", "additionalProperties": false, "required": []string{"revision", "assigneeId"},
				"description": "Repeat a list access update after task_list_assignments with the returned revision. Choose an eligible user or null to unassign the affected tasks atomically.",
				"properties": apiMap{
					"revision":   apiMap{"type": "string", "pattern": "^[0-9a-f]{64}$"},
					"assigneeId": nullable(schemaRef("RecordId")),
				},
			}
		}
		if action == "read" {
			schema["x-mpcrm-actions"] = o.Actions
			if o.Label != "" {
				schema["title"] = o.Label
			}
			if o.Pipeline != "" {
				schema["x-mpcrm-stage-field"] = o.Pipeline
			}
			if len(o.Transitions) > 0 {
				schema["x-mpcrm-transitions"] = o.Transitions
			}
		}
		schemas[schemaName+suffix] = schema
	}
	trash, values := objectSchema(schemas["TrashedRow"].(apiMap))
	values["values"] = schemaRef("RecordValues" + suffix)
	schemas["TrashedRow"+suffix] = trash
	for name, row := range map[string]string{"RecordPage": "Record", "QueryPage": "Record", "TrashPage": "TrashedRow"} {
		schema, props := objectSchema(schemas[name].(apiMap))
		items := maps.Clone(props["items"].(apiMap))
		items["items"] = schemaRef(row + suffix)
		props["items"] = items
		schemas[name+suffix] = schema
	}
	if len(o.Transitions) > 0 {
		schema, props := objectSchema(schemas["TransitionCommand"].(apiMap))
		stages := map[string]bool{}
		for _, e := range o.Transitions {
			stages[e.To] = true
		}
		props["to"] = apiMap{"type": "string", "enum": slices.Sorted(maps.Keys(stages))}
		props["values"] = schemaRef("UpdateRecordValues" + suffix)
		schemas["TransitionCommand"+suffix] = schema
	}
}

func relationChoices(o integrations.Object, id string) ([]string, []string) {
	var fields []string
	targets := map[string]bool{}
	for key, f := range o.Fields {
		// A label-only relation supports GET even without a readable target.
		if f.Relation == "" || id != "getRecordRelation" && (len(f.Targets) == 0 || !f.Update) {
			continue
		}
		fields = append(fields, key)
		for _, target := range f.Targets {
			targets[target] = true
		}
	}
	slices.Sort(fields)
	return fields, slices.Sorted(maps.Keys(targets))
}

// Clone the media type before replacing its JSON schema. The same platform
// response or request body may appear under several different object paths.
func bindJSON(template apiMap, schema apiMap) apiMap {
	bound := maps.Clone(template)
	content := maps.Clone(template["content"].(apiMap))
	media := maps.Clone(content["application/json"].(apiMap))
	media["schema"] = schema
	content["application/json"] = media
	bound["content"] = content
	return bound
}

func bindRecordOperation(op apiMap, o integrations.Object, components apiMap) {
	suffix := "_" + o.Object
	id := strings.TrimSuffix(op["operationId"].(string), suffix)
	params, _ := op["parameters"].([]any)
	for i, raw := range params {
		p := raw.(apiMap)
		switch p["$ref"] {
		case "#/components/parameters/RelationKey", "#/components/parameters/TargetObject":
			fields, targets := relationChoices(o, id)
			key, choices := "field", fields
			if p["$ref"] == "#/components/parameters/TargetObject" {
				key, choices = "targetObject", targets
			}
			params[i] = apiMap{"name": key, "in": "path", "required": true, "schema": apiMap{"type": "string", "enum": choices}}
		}
	}
	if body, ok := op["requestBody"].(apiMap); ok {
		if schema := recordCommand(id, o, components["schemas"].(apiMap)); schema != nil {
			op["requestBody"] = bindJSON(body, schema)
		}
	}
	responses := maps.Clone(op["responses"].(apiMap))
	for code, raw := range responses {
		ref, _ := raw.(apiMap)["$ref"].(string)
		name := strings.TrimPrefix(ref, "#/components/responses/")
		switch name {
		case "UnlinkRepresentation":
			template := components["responses"].(apiMap)[name].(apiMap)
			responses[code] = bindJSON(template, schemaRef("Record"+suffix))
		case "Record", "RecordPage", "QueryPage", "TrashedRow", "TrashPage":
			template := components["responses"].(apiMap)[name].(apiMap)
			responses[code] = bindJSON(template, schemaRef(name+suffix))
		}
	}
	op["responses"] = responses
}

// Keep the platform's request constraints and narrow the change values
// and available actions where the operation has a single root object.
func recordCommand(id string, o integrations.Object, schemas apiMap) apiMap {
	suffix := "_" + o.Object
	switch id {
	case "createRecord":
		return schemaRef("CreateRecord" + suffix)
	case "updateRecord":
		return schemaRef("UpdateRecord" + suffix)
	case "previewRecordTransition", "transitionRecord":
		return schemaRef("TransitionCommand" + suffix)
	case "setRecordRelation":
		schema, props := objectSchema(schemas["SetRelation"].(apiMap))
		props["values"] = apiMap{"type": "object", "properties": recordProperties(o, "relation"), "additionalProperties": false}
		return schema
	case "upsertRecord":
		schema, props := objectSchema(schemas["UpsertCommand"].(apiMap))
		var values []any
		if slices.Contains(o.Actions, "create") {
			values = append(values, schemaRef("CreateRecordValues"+suffix))
		}
		if slices.Contains(o.Actions, "update") {
			values = append(values, schemaRef("UpdateRecordValues"+suffix))
		}
		props["values"] = apiMap{"anyOf": values, "minProperties": 1, "x-mpcrm-unique-keys": o.UniqueKeys}
		return schema
	case "mergeRecords":
		schema, props := objectSchema(schemas["MergeCommand"].(apiMap))
		props["values"] = schemaRef("UpdateRecordValues" + suffix)
		return schema
	case "restoreRecord", "previewRecordLifecycle":
		name := "RestoreCommand"
		if id == "previewRecordLifecycle" {
			name = "LifecyclePreviewRequest"
		}
		schema, props := objectSchema(schemas[name].(apiMap))
		if id == "previewRecordLifecycle" {
			restrictActions(props, o)
		}
		delete(props, "values")
		if slices.Contains(o.Actions, "restore") && slices.Contains(o.Actions, "update") {
			if values := recordProperties(o, "restore"); len(values) > 0 {
				props["values"] = apiMap{"type": "object", "properties": values, "additionalProperties": false, "minProperties": 1}
			}
		}
		return schema
	case "applyRecordBatch":
		schema, props := objectSchema(schemas["BatchCommand"].(apiMap))
		restrictActions(props, o)
		if slices.Contains(o.Actions, "update") {
			props["values"] = apiMap{"$ref": "#/components/schemas/UpdateRecordValues" + suffix, "minProperties": 1}
		}
		return schema
	}
	return nil
}

func restrictActions(props apiMap, o integrations.Object) {
	var actions []string
	for _, item := range props["action"].(apiMap)["enum"].([]any) {
		if action := item.(string); slices.Contains(o.Actions, action) {
			actions = append(actions, action)
		}
	}
	props["action"] = apiMap{"type": "string", "enum": actions}
}

func actionValueSchema(p workflows.Parameter) apiMap {
	kind, multiple := strings.CutSuffix(p.Kind, "[]")
	value := scalarSchema(kind, true)
	switch {
	case len(p.Columns) > 0:
		value = actionValuesSchema(p.Columns)
	case len(p.Options) > 0:
		value["enum"] = p.Options
	case p.Component == "rich_text":
		value = schemaRef("Document")
	case p.Component == "currency":
		value = apiMap{
			"type": "object", "additionalProperties": false, "required": []string{"value", "currency"},
			"properties": apiMap{
				"value":    apiMap{"type": "string", "maxLength": fieldtypes.MaxDecimalLength, "pattern": `^-?(0|[1-9][0-9]*)(\.[0-9]+)?$`},
				"currency": apiMap{"type": "string", "pattern": "^[A-Z]{3}$"},
			},
		}
	case kind == "json":
		value = apiMap{"not": apiMap{"type": "null"}}
	case p.Component == "duration":
		limits := records.EditorValidation().Limits.Duration
		value["minimum"], value["maximum"] = limits.Min, limits.Max
	case p.Component == "email" || p.Component == "multi_email":
		value["format"] = "email"
	case p.Component == "url" || p.Component == "multi_url":
		value["format"] = "uri"
		value["pattern"] = `^[Hh][Tt][Tt][Pp][Ss]?://`
	case p.Component == "phone" || p.Component == "multi_phone":
		value["pattern"] = `^\+[1-9][0-9]{1,14}$`
	case p.Required && (p.Component == "short_text" || p.Component == "long_text"):
		value["pattern"] = `\S`
	}
	if multiple {
		value = apiMap{"type": "array", "items": value, "maxItems": workflows.MaxIterations}
		if p.Required && (p.Component != "" || p.Target != "" || len(p.Columns) > 0 || len(p.Options) > 0) {
			value["minItems"] = 1
		}
	}
	if p.Target != "" {
		value["x-mpcrm-targets"] = []string{p.Target}
	}
	if p.Component != "" {
		value["x-mpcrm-type"] = p.Component
	}
	if !p.Required {
		return nullable(value)
	}
	return value
}

func actionValuesSchema(params workflows.Parameters) apiMap {
	fields := apiMap{}
	var required []string
	for name, p := range params {
		fields[name] = actionValueSchema(p)
		if p.Required {
			required = append(required, name)
		}
	}
	values := apiMap{"type": "object", "properties": fields, "additionalProperties": false}
	if len(required) > 0 {
		slices.Sort(required)
		values["required"] = required
	}
	return values
}

func bindActionInput(op apiMap, a workflows.Action) {
	values := actionValuesSchema(a.Parameters)
	props := apiMap{"values": values}
	var inputs []string
	if values["required"] != nil {
		inputs = append(inputs, "values")
	}
	switch a.Scope {
	case "record":
		inputs = append(inputs, "id")
		props["id"] = schemaRef("RecordId")
	case "selection":
		inputs = append(inputs, "ids")
		props["ids"] = apiMap{"type": "array", "items": schemaRef("RecordId"), "uniqueItems": true, "minItems": 1, "maxItems": records.MaxRequestRecords}
	}
	schema := apiMap{"type": "object", "additionalProperties": false, "properties": props}
	if len(inputs) > 0 {
		schema["required"] = inputs
	}
	op["requestBody"] = bindJSON(op["requestBody"].(apiMap), schema)
}
