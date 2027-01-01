package main

import (
	"maps"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

func workflowEndpoints() []endpoint {
	return []endpoint{
		{"GET", "/admin/workflow-fields", "List workflow-only fields for this object under the editor's record permissions", "200", ""},
		{"POST", "/admin/workflow-fields", "Publish a hidden scalar field for workflow steps as an administrator", "200", "CreateWorkflowField"},
		{"POST", "/records/{object}/{id}/view", "Signal a single card opening for enabled view workflows. Reuse the opening key on retries.", "204", ""},
		{"GET", "/admin/workflow-actions", "List launch settings without exposing workflow drafts", "200", ""},
		{"GET", "/admin/workflow-actions/{key}", "Read action settings and visible publication status", "200", ""},
		{"PUT", "/admin/workflow-actions/{key}", "Apply an action at its expected revision without changing its target", "200", "SaveAction"},
		{"GET", "/admin/workflows", "List authorized workflow or manual action summaries in key order", "200", ""},
		{"GET", "/admin/workflows/http-origins", "List approved direct HTTPS origins for an administrator", "200", ""},
		{"GET", "/workflow-runs", "List accessible runs, newest first. Administrators can inspect all initiators", "200", ""},
		{"GET", "/admin/workflows/{key}", "Read a workflow draft and active revision", "200", ""},
		{"PUT", "/admin/workflows/{key}", "Save at the expected revision and optional published version or create at revision zero", "200", "SaveWorkflow"},
		{"DELETE", "/admin/workflows/{key}", "Remove an unreferenced workflow as an administrator and preserve its run history", "204", "DeleteWorkflow"},
		{"POST", "/admin/workflows/{key}/publish", "Publish the draft, resume the last publication or deactivate future launches", "200", "PublishWorkflow"},
		{"GET", "/admin/workflow-assignments", "List pending human steps and visible assignee names as an administrator", "200", ""},
		{"GET", "/workflow-inbox", "List the current account's pending workflow requests", "200", ""},
		{"POST", "/workflow-tasks/{id}/cancel", "Delete a waiting task and cancel the initiating run and its unfinished branches", "204", "CancelWorkflowTask"},
		{"POST", "/workflow-runs/{id}/answer", "Answer the currently assigned approval or form", "204", "WorkflowAnswer"},
	}
}

func workflowParameters(r endpoint, params []any, success, responses obj) []any {
	switch r.path {
	case "/admin/workflow-fields":
		if r.method == "GET" {
			params = append(params, obj{"name": "object", "in": "query", "required": true, "schema": obj{"type": "string", "pattern": "^[A-Z][A-Za-z0-9]{0,127}$"}})
			success["content"] = jsonContent(ref("WorkflowFields"))
		} else {
			success["content"] = jsonContent(ref("WorkflowFieldRevision"))
		}
	case "/records/{object}/{id}/view":
		params = []any{obj{"$ref": "#/components/parameters/ObjectKey"}, obj{"$ref": "#/components/parameters/RecordID"},
			obj{"name": "Idempotency-Key", "in": "header", "required": true, "schema": obj{"type": "string", "pattern": "^[ -~]{1,128}$"}}}
	case "/admin/workflows/http-origins":
		success["content"] = jsonContent(obj{"type": "object", "required": []string{"origins"}, "additionalProperties": false, "properties": obj{"origins": obj{"type": "array", "items": obj{"type": "string", "format": "uri"}}}})
	case "/admin/workflows", "/admin/workflow-actions", "/workflow-runs":
		page, cursor := "WorkflowDraftPage", ref("WorkflowKey")
		if r.path == "/admin/workflow-actions" {
			page = "ManagedActionPage"
		}
		if r.path == "/workflow-runs" {
			page, cursor = "WorkflowRunPage", ref("RecordId")
			params = append(params, obj{"in": "query", "name": "process", "schema": ref("WorkflowKey")})
		}
		params = append(params, obj{"in": "query", "name": "cursor", "schema": cursor},
			obj{"in": "query", "name": "limit", "schema": obj{"type": "integer", "minimum": 1, "maximum": records.MaxRequestRecords, "default": 50}})
		success["content"] = jsonContent(ref(page))
	case "/admin/workflow-actions/{key}":
		params = []any{obj{"$ref": "#/components/parameters/WorkflowKey"}}
		success["content"] = jsonContent(ref("ManagedAction"))
	case "/admin/workflows/{key}", "/admin/workflows/{key}/publish":
		params = []any{obj{"$ref": "#/components/parameters/WorkflowKey"}}
		if r.method == "GET" {
			params = append(params, obj{"in": "query", "name": "version", "schema": ref("RecordVersion"), "description": "Open a historical publication with current revision preconditions."})
		}
		if r.method != "DELETE" {
			success["content"] = jsonContent(ref("WorkflowDraft"))
		}
	case "/workflow-inbox", "/admin/workflow-assignments":
		page := "WorkflowMonitor"
		if r.path == "/workflow-inbox" {
			page = "WorkflowInbox"
			params = append(params, obj{"in": "query", "name": "id", "schema": ref("RecordId"), "description": "Return only the current assignment on this run. Incompatible with cursor."})
		}
		params = append(params, obj{"in": "query", "name": "cursor", "schema": obj{"type": "string"}, "description": "Use nextCursor from the previous page."},
			obj{"in": "query", "name": "limit", "schema": obj{"type": "integer", "minimum": 1, "maximum": records.MaxRequestRecords, "default": records.MaxRequestRecords}})
		success["content"] = jsonContent(ref(page))
	case "/workflow-tasks/{id}/cancel":
		params = []any{obj{"$ref": "#/components/parameters/RecordID"}}
	case "/workflow-runs/{id}/answer":
		params = []any{obj{"$ref": "#/components/parameters/WorkflowRunID"}}
	default:
		return params
	}
	for _, code := range []string{"400", "401", "403", "404", "409", "503"} {
		responses[code] = webError(code)
	}
	if r.body != "" {
		responses["413"] = webError("413")
		responses["415"] = webError("415")
	}
	return params
}

func workflowSchemas(shared map[string]obj) map[string]obj {
	object := func(props obj, required ...string) obj {
		s := obj{"type": "object", "properties": props, "additionalProperties": false}
		if len(required) > 0 {
			s["required"] = required
		}
		return s
	}
	enum := func(values ...string) obj { return obj{"type": "string", "enum": values} }
	list := func(item obj) obj { return obj{"type": "array", "items": item} }
	text := obj{"type": "string"}
	flag := obj{"type": "boolean"}
	revision := obj{"type": "integer", "minimum": 0, "maximum": records.MaxSafeInteger}
	key := ref("WorkflowKey")
	binding := ref("WorkflowBinding")
	bindings := obj{"type": "object", "additionalProperties": binding}
	caption := obj{"type": "string", "maxLength": 120}
	button := object(obj{
		"label": caption, "hideIcon": flag,
		"icon":    obj{"type": "string", "maxLength": 100, "pattern": "^[a-z0-9]+(-[a-z0-9]+)*$", "description": "Tabler icon name. Legacy play maps to player-play."},
		"color":   enum(append(fieldtypes.CatalogColors(), "slate")...),
		"variant": enum("outline", "solid", "soft", "ghost", "link"), "iconOnly": flag,
		"position": obj{"type": "integer", "minimum": -100, "maximum": 100, "default": 0}, "placement": enum("toolbar", "menu"),
	})
	task := object(obj{
		"template": flag,
		"fields":   obj{"type": "object", "additionalProperties": binding, "propertyNames": enum("description", "listId", "taskTypeId", "priority", "tags", "start", "end", "deadline", "allDay", "duration", "reminderMinutes", "reminderOffsets")},
		"title":    obj{"type": "string", "maxLength": 256}, "description": obj{"type": "string", "maxLength": 4096},
		"approve": caption, "reject": caption, "decision": enum("approve", "reject"),
	})
	task["description"] = "Set template for {path}, legacy {{path}} or {{FUNCTION({path})}} in captions and rich text. The action description is separate from fields.description, a rich document literal. Only drafts and definitions include fields. Only an approval can rename or limit its two boolean outcomes."
	shared["WorkflowInput"]["properties"].(obj)["inputBindings"] = obj{
		"type": "object", "minProperties": 1, "maxProperties": 128, "propertyNames": key,
		"additionalProperties": object(obj{"expression": obj{"type": "string", "minLength": 1}}, "expression"),
	}
	shared["WorkflowAction"]["properties"].(obj)["button"] = ref("WorkflowButton")
	shared["WorkflowAction"]["properties"].(obj)["inline"] = flag
	shared["WorkflowAction"]["properties"].(obj)["outgoing"] = flag
	shared["WorkflowAction"]["properties"].(obj)["disabled"] = flag
	shared["WorkflowLaunch"]["properties"].(obj)["inline"] = flag
	shared["WorkflowReceipt"]["properties"].(obj)["inline"] = flag
	launches := shared["WorkflowReceipt"]["properties"].(obj)["launches"].(obj)
	launches["minItems"] = 1
	launches["description"] = "Accepted standalone action destinations, including the first one identified by id."
	for _, projection := range []string{"WorkflowEntry", "WorkflowRun"} {
		fields := shared[projection]["properties"].(obj)
		fields["nodeLabel"], fields["nodeKind"] = text, text
	}
	shared["WorkflowEntry"]["properties"].(obj)["diagnostic"] = ref("DiagnosticEvent")
	shared["WorkflowRun"]["properties"].(obj)["processLabel"] = text
	shared["WorkflowRun"]["properties"].(obj)["recordLabel"] = text
	shared["WorkflowRun"]["properties"].(obj)["actorLabel"] = text
	shared["WorkflowRun"]["properties"].(obj)["canControl"] = flag
	shared["Record"]["properties"].(obj)["workflowTask"] = object(obj{"runId": ref("RecordId"), "canCancel": flag})
	shared["WorkflowRun"]["properties"].(obj)["taskId"] = ref("RecordId")
	shared["WorkflowRun"]["properties"].(obj)["waitRevision"] = ref("RecordVersion")
	shared["WorkflowRun"]["properties"].(obj)["task"] = ref("WorkflowTask")
	shared["WorkflowRun"]["properties"].(obj)["approval"] = flag
	shared["WorkflowRun"]["properties"].(obj)["taskMove"] = object(obj{
		"field": enum("outcome", "taskTypeId", "listId", "stageId", "resourceId"), "boardId": ref("RecordId"),
	}, "field")
	shared["WorkflowRun"]["properties"].(obj)["result"] = obj{}
	shared["WorkflowRun"]["properties"].(obj)["root"] = ref("RecordId")
	shared["WorkflowRun"]["properties"].(obj)["delivery"] = enum("task", "inline")
	shared["WorkflowParameter"]["properties"].(obj)["label"] = caption
	shared["WorkflowParameter"]["properties"].(obj)["component"] = enum(workflows.ParameterComponents()...)
	shared["WorkflowParameter"]["properties"].(obj)["target"] = text
	shared["WorkflowParameter"]["properties"].(obj)["options"] = obj{"type": "array", "maxItems": 100, "uniqueItems": true, "items": obj{"type": "string", "maxLength": 200}}
	shared["WorkflowParameter"]["properties"].(obj)["columns"] = obj{"type": "object", "maxProperties": 4, "propertyNames": key, "additionalProperties": ref("WorkflowParameter")}
	command := object(obj{
		"op":     enum("create", "update", "delete", "restore", "transition", "link", "unlink"),
		"object": text, "id": binding, "version": binding, "values": bindings, "to": text,
		"field": text, "targetObject": text, "targetId": binding,
		"taskSource":      object(obj{"listId": binding, "boardId": binding, "crmObject": text}),
		"moveResponsible": binding,
	}, "op", "object")
	command["description"] = "Use a versioned ID except on create. Link operations also take field, targetObject and targetId. A transition needs a destination stage in to. Updating a Task can check its source list or CRM object and board. A literal null board means backlog."
	condition := object(obj{
		"left": binding, "operator": enum("eq", "ne", "gt", "gte", "lt", "lte", "contains", "exists"), "right": binding,
	}, "left", "operator")
	condition["description"] = "Use a comparison instead of test. Only exists omits the right operand."
	entry := object(obj{"key": binding, "value": binding}, "key", "value")
	httpOptions := object(obj{
		"origin":        obj{"type": "string", "format": "uri"},
		"method":        enum("GET", "POST", "PUT", "PATCH", "DELETE"),
		"url":           binding,
		"headerEntries": obj{"type": "array", "maxItems": 20, "items": entry},
		"bodyMode":      enum("none", "raw", "record", "fields", "changes"),
		"rawBody":       obj{"type": "string", "description": "UTF-8 text with scalar {{references}}. At most 100,000 bytes before and after substitution."},
		"bodyFields":    obj{"type": "array", "maxItems": 1000, "items": text},
		"bodyEntries":   obj{"type": "array", "maxItems": 100, "items": entry},
		"body":          binding,
		"headers": object(obj{
			"Accept-Language": binding, "Content-Language": binding, "X-Correlation-ID": binding, "X-Request-ID": binding,
		}),
		"batchSize": obj{"type": "integer", "minimum": 1, "maximum": records.MaxRequestRecords, "description": "Automatic JSON only. Send arrays of up to this many records from one launch, including a final array of one. Omit for one object per request."},
		"rateLimit": object(obj{
			"requests": obj{"type": "integer", "minimum": 1, "maximum": workflows.MaxRequestsPerPeriod},
			"period":   enum("second", "minute", "hour"),
		}, "requests", "period"),
		"timeoutSeconds": obj{"type": "integer", "minimum": 1, "maximum": workflows.MaxRequestSeconds},
	})
	httpOptions["description"] = "Signed subscriptions use POST, headers and at most 8 seconds. Direct requests require an administrator, a permitted origin, method and URL binding. Supply a path or a full URL at the same origin. Optional headerEntries bind each key and value separately. Direct requests allow at most 10 seconds and return status, contentType and body. Set rateLimit to space attempts evenly by destination. HTTP 429 defers delivery, including without a configured limit. " +
		"Use bodyMode none for no body or raw with rawBody for unwrapped text. Automatic modes record, fields (with bodyFields) and changes (journal triggers only) send event, object, id, timestamp and data. Changes contain data.before and data.after. Omit bodyMode to bind JSON with body, with (signed) or bodyEntries (direct)."
	position := object(obj{"x": obj{"type": "number"}, "y": obj{"type": "number"}}, "x", "y")
	selection := shared["RecordQuery"]["properties"].(obj)
	query := object(obj{
		"filter": selection["filter"], "sort": selection["sort"], "limit": selection["limit"],
		"offset": obj{"type": "integer", "minimum": 0, "maximum": 1000000},
	})
	query["description"] = "Read a page instead of one record by ID. Returns ids, items, page count and total matches. Selected fields on each item are available in a loop."
	nodes := obj{"type": "object", "propertyNames": key, "maxProperties": workflows.MaxNodes, "additionalProperties": ref("WorkflowNode")}
	node := object(obj{
		"delivery": enum("task", "inline"), "mode": enum("inputs", "context"),
		"label": caption, "position": position, "result": binding,
		"body":      object(obj{"start": text, "nodes": nodes}, "start", "nodes"),
		"branches":  obj{"type": "array", "minItems": 2, "maxItems": workflows.MaxBranches, "items": object(obj{"start": text, "nodes": nodes}, "start", "nodes")},
		"condition": condition, "query": query,
		"kind": enum("read", "command", "compound-command", "condition", "call", "foreach", "parallel", "http", "wait", "approval", "form", "end"),
		"next": key, "else": key,
		"commands": obj{"type": "array", "minItems": 1, "maxItems": 32, "items": ref("WorkflowCommand")},
		"object":   text, "id": binding, "fields": list(text), "test": binding, "process": key, "items": binding,
		"limit": obj{"type": "integer", "minimum": 1, "maximum": workflows.MaxIterations},
		"with":  bindings, "destination": ref("RecordId"), "http": httpOptions,
		"seconds":  obj{"type": "integer", "minimum": 1, "maximum": 31536000},
		"assignee": binding, "form": ref("WorkflowParameters"), "task": ref("WorkflowTask"),
	}, "kind")
	node["description"] = "A single command can stand alone. In a larger root graph connect each available output. Conditions and unrestricted approvals need both next and else. A command runs one operation and a compound command runs up to 32 atomically. A foreach runs an inline body or invokes process for a bounded collection. A missing edge in a body ends that iteration. Parallel branches run independently and share the same starting values. Only after all branches succeed does the optional next step run once. Context calls require the same object and scope. End steps can return one consistently typed result. HTTP uses either a subscription ID or an operator-approved HTTPS origin."
	eventCondition := obj{
		"events":    list(enum("create", "update", "restore", "delete", "purge", "relate", "unrelate", "assigned", "read", "task_assigned", "task_completed", "task_cancelled", "task_reopened", "task_rescheduled")),
		"fields":    obj{"type": "array", "items": text, "maxItems": 200, "uniqueItems": true},
		"fieldMode": enum("any", "all"), "filter": selection["filter"], "relationKey": text, "targetKey": text,
		"beforeFilter": selection["filter"],
	}
	triggerProperties := maps.Clone(eventCondition)
	maps.Copy(triggerProperties, obj{
		"conditions": obj{"type": "array", "items": object(eventCondition), "maxItems": workflows.MaxEventConditions,
			"description": "Alternative event conditions on a single trigger. Use the inline event fields for one condition or this array. Each match requires both beforeFilter (original values) and filter (final values) when present."},
		"offsetSeconds":   obj{"type": "integer", "minimum": -31536000, "maximum": 31536000},
		"startAt":         obj{"type": "string", "format": "date-time"},
		"intervalSeconds": obj{"type": "integer", "minimum": 60, "maximum": 31536000},
		"dateField":       text, "cron": text, "zone": text, "pipeline": flag,
		"webhookKey": obj{"$ref": "#/components/schemas/RecordId", "description": "Dedicated integration key ID authorized to start this process. Never send its bearer secret in a definition."},
	})
	actionSettings := object(obj{
		"label": obj{"type": "string", "minLength": 1, "maxLength": 256}, "object": text, "scope": enum("object", "record", "selection", "global"),
		"placements": obj{"type": "array", "minItems": 1, "items": enum("button", "api"), "uniqueItems": true},
		"parameters": ref("WorkflowParameters"), "button": ref("WorkflowButton"),
	}, "label", "scope", "placements")
	actionSettings["if"] = obj{"properties": obj{"scope": obj{"const": "global"}}}
	actionSettings["then"] = obj{"properties": obj{"object": obj{"const": ""}}}
	actionSettings["else"] = obj{"required": []string{"object"}}
	definition := object(obj{
		"label": text, "object": text, "scope": enum("", "object", "record", "selection"),
		"placements": obj{"type": "array", "items": enum("button", "api"), "uniqueItems": true}, "actionKey": key,
		"parameters": ref("WorkflowParameters"), "trigger": object(triggerProperties), "start": text, "button": ref("WorkflowButton"),
		"nodes": nodes, "triggerPosition": position,
		"suppressTriggers": flag, "compensation": key, "draftTrigger": enum("action", "schedule", "webhook", "dateField"),
	}, "label", "object", "scope", "start", "nodes")
	definition["description"] = "A draft can be incomplete. Publishing checks the graph, field bindings, input types, trigger compatibility, child versions and configured HTTP destinations."
	definition["if"] = obj{"required": []string{"actionKey"}}
	definition["then"] = obj{"properties": obj{"placements": obj{"maxItems": 0}}}
	answer := object(obj{"node": key, "waitRevision": ref("RecordVersion"), "values": obj{"type": "object", "propertyNames": key}}, "node", "values")
	answer["description"] = "Submit the pending node and values declared by its form. Include waitRevision from the assignment to reject answers to earlier questions on the same node. Approval requires the boolean approved."
	answer["examples"] = []any{obj{"node": "review", "values": obj{"approved": true}}}
	page := func(item, cursor obj) obj {
		return object(obj{"items": obj{"type": "array", "maxItems": records.MaxRequestRecords, "items": item}, "nextCursor": cursor}, "items")
	}
	draftSummary := object(obj{"key": key, "label": text, "object": text, "revision": ref("RecordVersion"), "published": revision,
		"workingVersion": ref("RecordVersion"), "activeVersion": revision, "previousFunctionalVersion": ref("RecordVersion"), "previousVersion": ref("RecordVersion"), "previousWebhook": flag,
		"publishedLabel": text, "publishedObject": text, "pipeline": flag, "scope": enum("object", "record", "selection"),
		"beforeSave": flag, "hasPublishedInputs": flag, "publishedScope": enum("object", "record", "selection"), "button": ref("WorkflowButton"),
		"webhook": flag, "publishedWebhook": flag, "combined": flag,
		"actionKey": key, "publishedAction": flag, "previousAction": flag,
		"placements": obj{"type": "array", "items": enum("button", "api"), "uniqueItems": true}},
		"key", "label", "object", "revision", "published")
	runSummary := object(obj{"id": ref("RecordId"), "process": key, "version": ref("RecordVersion"), "status": enum("pending", "running", "waiting", "completed", "failed", "cancelled"),
		"processLabel": text, "nodeLabel": text, "nodeKind": text, "actorLabel": text,
		"node": key, "createdAt": obj{"type": "string", "format": "date-time"}}, "id", "process", "version", "status", "node", "createdAt")
	// Rules share direct request bindings with the graph editor. Only their
	// non-sensitive settings and presence flags can make a round trip.
	direct := maps.Clone(httpOptions["properties"].(obj))
	delete(direct, "headers")
	direct["url"] = object(obj{"literal": text}, "literal")
	safe := maps.Clone(direct)
	for _, key := range []string{"url", "headerEntries", "bodyEntries", "body", "rawBody"} {
		delete(safe, key)
		in := maps.Clone(direct[key].(obj))
		in["writeOnly"] = true
		direct[key] = in
	}
	automatic := maps.Clone(triggerProperties)
	delete(automatic, "webhookKey")
	ruleTrigger := object(automatic)
	ruleTrigger["description"] = "An empty trigger accepts actions only. Record scope also accepts event conditions, date fields and pipeline transitions. Object scope supports schedules."
	managedAction := object(obj{"outgoingLabel": text, "key": key, "process": key, "outgoingId": ref("RecordId"), "published": revision, "revision": ref("RecordVersion"), "settings": ref("ActionSettings")}, "key", "published", "revision", "settings")
	saveAction := object(obj{"revision": revision, "process": key, "outgoingId": ref("RecordId"), "settings": ref("ActionSettings")}, "revision", "settings")
	for _, schema := range []obj{managedAction, saveAction} {
		schema["not"] = obj{"required": []string{"process", "outgoingId"}}
	}
	managedAction["description"] = "A standalone action omits both target fields. Its published value is the action revision when at least one active subscriber is visible, otherwise zero. Legacy actions report the active version of their fixed target."
	saveAction["description"] = "Omit process and outgoingId for a standalone action. Set actionKey on each subscribing workflow or outgoing rule. An existing fixed target must be preserved."
	createRule := obj{"label": text, "active": flag, "object": text, "scope": enum("record", "object", "global"), "actionKey": key, "parameters": ref("WorkflowParameters"), "trigger": ruleTrigger,
		"http": object(direct, "origin", "method", "url"), "primaryDisabled": flag,
		"additional": object(obj{"active": flag, "origin": text, "url": direct["url"]}, "active", "origin", "url")}
	editRule := maps.Clone(createRule)
	maps.Copy(editRule, obj{"revision": ref("RecordVersion"), "http": object(direct, "origin", "method"),
		"keepURL": flag, "keepBody": flag, "keepHeaders": flag,
		"additional": object(obj{"active": flag, "origin": text, "url": direct["url"], "keepURL": flag}, "active", "origin")})
	preview := maps.Clone(editRule)
	preview["values"] = obj{"type": "object", "additionalProperties": obj{}}
	preview["id"], preview["recordId"] = ref("RecordId"), ref("RecordId")
	test := maps.Clone(preview)
	test["version"], test["preparedAt"] = ref("RecordVersion"), obj{"type": "string", "format": "date-time"}
	recipient := object(obj{"destination": enum("primary", "additional"), "url": text, "status": obj{"type": "integer"}, "response": text, "failed": flag}, "destination")
	example := object(obj{"version": test["version"], "preparedAt": test["preparedAt"], "method": direct["method"], "headers": obj{"type": "object", "additionalProperties": text}, "body": text, "contentType": text, "items": list(recipient)}, "preparedAt", "method", "items")
	example["description"] = "Saved request values and any response body that could echo them are omitted. Tests include a status or failed flag per address."
	visibleRule := maps.Clone(editRule)
	visibleRule["versions"] = list(ref("RecordVersion"))
	editRule["fromVersion"] = ref("RecordVersion")
	visibleRule["id"] = ref("RecordId")
	visibleRule["http"] = object(safe, "origin", "method")
	visibleRule["additional"] = object(obj{"active": flag, "origin": text, "keepURL": flag}, "active", "origin", "keepURL")
	visibleRule["workingVersion"], visibleRule["activeVersion"] = ref("RecordVersion"), revision
	createRule["draft"], editRule["draft"] = flag, flag
	overview := object(obj{"workingVersion": ref("RecordVersion"), "activeVersion": revision, "id": ref("RecordId"), "revision": ref("RecordVersion"), "active": flag, "label": text, "object": text, "primaryDisabled": flag, "additionalActive": flag}, "id", "revision", "active", "label", "object")
	attempt := object(obj{"diagnostic": ref("DiagnosticEvent"), "at": obj{"type": "string", "format": "date-time"}, "status": obj{"type": "integer"}, "retryCount": obj{"type": "integer", "minimum": 0}}, "at", "retryCount")
	delivery := object(obj{"diagnostic": ref("DiagnosticEvent"), "nextAt": obj{"type": "string", "format": "date-time"}, "attempts": list(attempt), "id": ref("RecordId"), "destination": enum("primary", "additional"), "at": obj{"type": "string", "format": "date-time"}, "state": enum("queued", "running", "delivered", "skipped", "failed", "canceled", "retrying", "waiting", "httpRecordTooLarge", "httpBatchChanged"), "status": obj{"type": "integer"}}, "id", "at", "state", "destination")
	digest := obj{"type": "string", "pattern": "^[a-f0-9]{64}$"}
	return map[string]obj{
		"PreviewOutgoing":       object(preview, "label", "object", "scope", "trigger", "active", "http"),
		"TestOutgoing":          object(test, "label", "object", "scope", "trigger", "active", "http", "preparedAt"),
		"OutgoingExample":       example,
		"OutgoingPage":          object(obj{"items": list(overview), "more": flag, "origins": list(text)}, "items", "more"),
		"CreateOutgoing":        object(createRule, "label", "object", "scope", "trigger", "active", "http"),
		"EditOutgoing":          object(editRule, "revision", "label", "object", "scope", "trigger", "active", "http"),
		"SwitchOutgoing":        object(obj{"revision": ref("RecordVersion"), "active": flag, "recover": enum("primary", "additional")}, "revision", "active"),
		"DeleteOutgoing":        object(obj{"revision": ref("RecordVersion")}, "revision"),
		"OutgoingRule":          object(visibleRule, "id", "revision", "label", "object", "scope", "trigger", "active", "http", "keepURL"),
		"OutgoingHistory":       object(obj{"items": list(delivery)}, "items"),
		"WorkflowFields":        object(obj{"revision": digest, "add": flag, "fields": obj{"type": "object", "additionalProperties": ref("RecordFieldDescription")}}, "revision", "add", "fields"),
		"WorkflowFieldRevision": object(obj{"revision": digest}, "revision"),
		"CreateWorkflowField":   object(obj{"object": text, "label": obj{"type": "string", "maxLength": 120}, "revision": digest, "key": obj{"type": "string", "pattern": "^[a-z][A-Za-z0-9]{0,62}$"}, "type": enum(metadata.WorkflowFieldTypes()...), "publishExternal": obj{"type": "boolean", "default": false}}, "object", "revision", "key", "type"),
		"WorkflowButton":        button,
		"CancelWorkflowTask":    object(obj{"version": ref("RecordVersion"), "confirm": obj{"type": "boolean", "enum": []bool{true}}}, "version", "confirm"),
		"WorkflowTask":          task,
		"ActionSettings":        actionSettings,
		"ManagedAction":         managedAction,
		"ManagedActionPage":     page(ref("ManagedAction"), key),
		"SaveAction":            saveAction,
		"WorkflowDraftPage":     page(draftSummary, key),
		"WorkflowRunPage":       page(runSummary, ref("RecordId")),
		"WorkflowBinding": {"oneOf": []any{
			object(obj{"ref": text}, "ref"), object(obj{"literal": obj{}}, "literal"), object(obj{"expression": text}, "expression"),
			object(obj{"draft": object(obj{"kind": enum("json", "expression"), "source": text}, "kind", "source")}, "draft"),
		}, "description": "A frame reference, typed JSON literal or expression. Unfinished draft inputs cannot run. Only outputs available along every incoming path are in scope."},
		"WorkflowCommand": command, "WorkflowNode": node, "WorkflowDefinition": definition,
		"WorkflowDraft": object(obj{"versions": list(ref("RecordVersion")), "revision": ref("RecordVersion"), "published": revision, "publishedWebhook": flag, "publishedAction": flag,
			"integrationLabels": obj{"type": "object", "additionalProperties": text}, "publishedInputs": object(obj{"label": text, "scope": enum("object", "record", "selection"), "parameters": ref("WorkflowParameters")}, "label", "scope"),
			"workingVersion": ref("RecordVersion"), "activeVersion": revision, "previousFunctionalVersion": ref("RecordVersion"), "previousVersion": ref("RecordVersion"), "previousWebhook": flag, "definition": ref("WorkflowDefinition")}, "revision", "published", "definition"),
		"SaveWorkflow":   object(obj{"revision": revision, "published": revision, "definition": ref("WorkflowDefinition")}, "revision", "definition"),
		"DeleteWorkflow": object(obj{"revision": ref("RecordVersion"), "published": revision}, "revision", "published"),
		"PublishWorkflow": {"oneOf": []any{
			object(obj{"revision": ref("RecordVersion"), "published": revision, "active": obj{"const": true}, "fromVersion": ref("RecordVersion"), "definition": ref("WorkflowDefinition")}, "revision", "published", "active", "fromVersion", "definition"),
			object(obj{"revision": ref("RecordVersion"), "published": revision, "active": flag}, "revision", "active"),
			object(obj{"revision": ref("RecordVersion"), "published": revision, "active": obj{"const": true}, "resumeVersion": ref("RecordVersion")}, "revision", "active", "resumeVersion"),
		}, "description": "Use resumeVersion equal to the inactive workflow's previousVersion to reactivate that graph with its pinned children under the current publisher. The draft stays editable at the next revision."},
		"WorkflowMonitor": page(object(obj{
			"id": ref("RecordId"), "process": key, "version": ref("RecordVersion"), "node": key,
			"processLabel": text, "nodeLabel": text, "nodeKind": text, "assigneeLabel": text,
		}, "id", "process", "version", "node", "processLabel", "nodeKind"), text),
		"WorkflowInbox":  page(ref("WorkflowRun"), text),
		"WorkflowAnswer": answer,
	}
}
