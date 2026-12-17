package main

import (
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

func workflowEndpoints() []endpoint {
	return []endpoint{
		{"POST", "/records/{object}/{id}/view", "Signal a single card opening for enabled view workflows. Reuse the opening key on retries.", "204", ""},
		{"GET", "/admin/workflows", "List authorized workflow or manual action summaries in key order", "200", ""},
		{"GET", "/workflow-runs", "List this account's runs, optionally for one process, newest first", "200", ""},
		{"GET", "/admin/workflows/{key}", "Read a workflow draft and active revision", "200", ""},
		{"PUT", "/admin/workflows/{key}", "Save a draft at its current revision or create it at revision zero", "200", "SaveWorkflow"},
		{"POST", "/admin/workflows/{key}/publish", "Publish the draft, resume the last publication or deactivate future launches", "200", "PublishWorkflow"},
		{"GET", "/workflow-inbox", "List the current account's pending workflow requests", "200", ""},
		{"POST", "/workflow-runs/{id}/answer", "Answer the currently assigned approval or form", "204", "WorkflowAnswer"},
	}
}

func workflowParameters(r endpoint, params []any, success, responses obj) []any {
	switch r.path {
	case "/records/{object}/{id}/view":
		params = []any{obj{"$ref": "#/components/parameters/ObjectKey"}, obj{"$ref": "#/components/parameters/RecordID"},
			obj{"name": "Idempotency-Key", "in": "header", "required": true, "schema": obj{"type": "string", "pattern": "^[ -~]{1,128}$"}}}
	case "/admin/workflows", "/workflow-runs":
		page, cursor := "WorkflowDraftPage", ref("WorkflowKey")
		if r.path == "/workflow-runs" {
			page, cursor = "WorkflowRunPage", ref("RecordId")
			params = append(params, obj{"in": "query", "name": "process", "schema": ref("WorkflowKey")})
		}
		params = append(params, obj{"in": "query", "name": "cursor", "schema": cursor},
			obj{"in": "query", "name": "limit", "schema": obj{"type": "integer", "minimum": 1, "maximum": records.MaxRequestRecords, "default": 50}})
		success["content"] = jsonContent(ref(page))
	case "/admin/workflows/{key}", "/admin/workflows/{key}/publish":
		params = []any{obj{"$ref": "#/components/parameters/WorkflowKey"}}
		success["content"] = jsonContent(ref("WorkflowDraft"))
	case "/workflow-inbox":
		success["content"] = jsonContent(ref("WorkflowInbox"))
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
		"label": caption, "icon": enum("bolt", "play", "check", "send", "edit", "copy", "clock", "mail", "file", "user", "star", "flag"),
		"color":   enum("blue", "green", "teal", "orange", "red", "purple", "pink", "slate"),
		"variant": enum("outline", "solid", "soft", "ghost", "link"), "iconOnly": flag,
		"position": obj{"type": "integer", "minimum": -100, "maximum": 100, "default": 0},
	})
	task := object(obj{
		"template": flag,
		"title":    obj{"type": "string", "maxLength": 256}, "description": obj{"type": "string", "maxLength": 4096},
		"approve": caption, "reject": caption, "decision": enum("approve", "reject"),
	})
	task["description"] = "Set template to substitute scalar {{path}} bindings in title and description. A pending task returns rendered text. Only an approval can rename or limit its two boolean outcomes."
	shared["WorkflowInput"]["properties"].(obj)["inputBindings"] = obj{
		"type": "object", "minProperties": 1, "maxProperties": 128, "propertyNames": key,
		"additionalProperties": object(obj{"expression": obj{"type": "string", "minLength": 1}}, "expression"),
	}
	shared["WorkflowAction"]["properties"].(obj)["button"] = ref("WorkflowButton")
	shared["WorkflowAction"]["properties"].(obj)["inline"] = flag
	shared["WorkflowRun"]["properties"].(obj)["task"] = ref("WorkflowTask")
	shared["WorkflowRun"]["properties"].(obj)["approval"] = flag
	shared["WorkflowRun"]["properties"].(obj)["taskMove"] = object(obj{
		"field": enum("outcome", "taskTypeId"), "boardId": ref("RecordId"),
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
	httpOptions := object(obj{
		"body": binding,
		"headers": object(obj{
			"Accept-Language": binding, "Content-Language": binding, "X-Correlation-ID": binding, "X-Request-ID": binding,
		}),
		"timeoutSeconds": obj{"type": "integer", "minimum": 1, "maximum": workflows.MaxHTTPTimeoutSeconds},
	})
	httpOptions["description"] = "Signed JSON POST to a configured subscription. Bind the entire body or use with for JSON properties. Informational headers accept one language tag or an identifier, up to 128 ASCII bytes. They are outside the body signature."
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
		"condition": condition, "query": query,
		"kind": enum("read", "command", "compound-command", "condition", "call", "foreach", "http", "wait", "approval", "form", "end"),
		"next": key, "else": key,
		"commands": obj{"type": "array", "minItems": 1, "maxItems": 32, "items": ref("WorkflowCommand")},
		"object":   text, "id": binding, "fields": list(text), "test": binding, "process": key, "items": binding,
		"limit": obj{"type": "integer", "minimum": 1, "maximum": workflows.MaxIterations},
		"with":  bindings, "destination": ref("RecordId"), "http": httpOptions,
		"seconds":  obj{"type": "integer", "minimum": 1, "maximum": 31536000},
		"assignee": binding, "form": ref("WorkflowParameters"), "task": ref("WorkflowTask"),
	}, "kind")
	node["description"] = "A single command can stand alone. In a larger root graph connect each available output. Conditions and unrestricted approvals need both next and else. A command runs one operation and a compound command runs up to 32 atomically. A foreach runs an inline body or invokes process for a bounded collection. A missing edge in a body ends that iteration. Context calls require the same object and scope. End steps can return one consistently typed result. HTTP uses an existing destination ID."
	trigger := object(obj{
		"events":    list(enum("create", "update", "restore", "delete", "purge", "relate", "unrelate", "read", "task_assigned", "task_completed", "task_cancelled", "task_reopened", "task_rescheduled")),
		"fields":    obj{"type": "array", "items": text, "maxItems": 200, "uniqueItems": true},
		"fieldMode": enum("any", "all"), "filter": selection["filter"], "relationKey": text, "targetKey": text,
		"offsetSeconds":   obj{"type": "integer", "minimum": -31536000, "maximum": 31536000},
		"startAt":         obj{"type": "string", "format": "date-time"},
		"intervalSeconds": obj{"type": "integer", "minimum": 60, "maximum": 31536000},
		"dateField":       text, "cron": text, "zone": text, "pipeline": flag,
		"webhookKey": obj{"$ref": "#/components/schemas/RecordId", "description": "Dedicated integration key ID authorized to start this process. Never send its bearer secret in a definition."},
	})
	definition := object(obj{
		"label": text, "object": text, "scope": enum("", "object", "record", "selection"),
		"placements": obj{"type": "array", "items": enum("button", "api"), "uniqueItems": true},
		"parameters": ref("WorkflowParameters"), "trigger": trigger, "start": text, "button": ref("WorkflowButton"),
		"nodes": nodes, "triggerPosition": position,
		"suppressTriggers": flag, "compensation": key,
	}, "label", "object", "scope", "start", "nodes")
	definition["description"] = "A draft can be incomplete. Publishing checks the graph, field bindings, input types, trigger compatibility, child versions and configured HTTP destinations."
	answer := object(obj{"node": key, "values": obj{"type": "object", "propertyNames": key}}, "node", "values")
	answer["description"] = "Submit the pending node and values declared by its form. Approval requires the boolean approved."
	answer["examples"] = []any{obj{"node": "review", "values": obj{"approved": true}}}
	page := func(item, cursor obj) obj {
		return object(obj{"items": obj{"type": "array", "maxItems": records.MaxRequestRecords, "items": item}, "nextCursor": cursor}, "items")
	}
	draftSummary := object(obj{"key": key, "label": text, "object": text, "revision": ref("RecordVersion"), "published": revision,
		"previousVersion": ref("RecordVersion"), "previousWebhook": flag,
		"publishedLabel": text, "publishedObject": text, "pipeline": flag, "scope": enum("object", "record", "selection"),
		"publishedScope": enum("object", "record", "selection"), "button": ref("WorkflowButton"),
		"webhook": flag, "publishedWebhook": flag, "combined": flag,
		"placements": obj{"type": "array", "items": enum("button", "api"), "uniqueItems": true}},
		"key", "label", "object", "revision", "published")
	runSummary := object(obj{"id": ref("RecordId"), "process": key, "version": ref("RecordVersion"), "status": enum("pending", "running", "waiting", "completed", "failed", "cancelled"),
		"node": key, "createdAt": obj{"type": "string", "format": "date-time"}}, "id", "process", "version", "status", "node", "createdAt")
	return map[string]obj{
		"WorkflowButton":    button,
		"WorkflowTask":      task,
		"WorkflowDraftPage": page(draftSummary, key),
		"WorkflowRunPage":   page(runSummary, ref("RecordId")),
		"WorkflowBinding": {"oneOf": []any{
			object(obj{"ref": text}, "ref"), object(obj{"literal": obj{}}, "literal"), object(obj{"expression": text}, "expression"),
		}, "description": "A frame reference, typed JSON literal or expression. Only outputs available along every incoming path are in scope."},
		"WorkflowCommand": command, "WorkflowNode": node, "WorkflowDefinition": definition,
		"WorkflowDraft": object(obj{"revision": ref("RecordVersion"), "published": revision, "publishedWebhook": flag,
			"previousVersion": ref("RecordVersion"), "previousWebhook": flag, "definition": ref("WorkflowDefinition")}, "revision", "published", "definition"),
		"SaveWorkflow": object(obj{"revision": revision, "definition": ref("WorkflowDefinition")}, "revision", "definition"),
		"PublishWorkflow": {"oneOf": []any{
			object(obj{"revision": ref("RecordVersion"), "active": flag}, "revision", "active"),
			object(obj{"revision": ref("RecordVersion"), "active": obj{"const": true}, "resumeVersion": ref("RecordVersion")}, "revision", "active", "resumeVersion"),
		}, "description": "Use resumeVersion equal to the inactive workflow's previousVersion to reactivate that graph with its pinned children under the current publisher. The draft stays editable at the next revision."},
		"WorkflowInbox":  object(obj{"items": obj{"type": "array", "maxItems": records.MaxRequestRecords, "items": ref("WorkflowRun")}}, "items"),
		"WorkflowAnswer": answer,
	}
}
