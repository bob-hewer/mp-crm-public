package main

import (
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

func workflowEndpoints() []endpoint {
	return []endpoint{
		{"GET", "/admin/workflows/{key}", "Read a workflow draft and active revision", "200", ""},
		{"PUT", "/admin/workflows/{key}", "Save a draft at its current revision or create it at revision zero", "200", "SaveWorkflow"},
		{"POST", "/admin/workflows/{key}/publish", "Validate and activate a workflow revision or deactivate future launches", "200", "PublishWorkflow"},
		{"GET", "/workflow-inbox", "List the current account's pending workflow requests", "200", ""},
		{"POST", "/workflow-runs/{id}/answer", "Answer the currently assigned approval or form", "204", "WorkflowAnswer"},
	}
}

func workflowParameters(r endpoint, params []any, success, responses obj) []any {
	switch r.path {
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

func workflowSchemas() map[string]obj {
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
	command := object(obj{
		"op":     enum("create", "update", "delete", "transition", "link", "unlink"),
		"object": text, "id": binding, "version": binding, "values": bindings, "to": text,
		"field": text, "targetObject": text, "targetId": binding,
	}, "op", "object")
	command["description"] = "Use a versioned ID except on create. Link operations also take field, targetObject and targetId. A transition needs a destination stage in to."
	node := object(obj{
		"kind": enum("read", "command", "compound-command", "condition", "call", "foreach", "http", "wait", "approval", "form", "end"),
		"next": key, "else": key,
		"commands": obj{"type": "array", "minItems": 1, "maxItems": 32, "items": ref("WorkflowCommand")},
		"object":   text, "id": binding, "fields": list(text), "test": binding, "process": key, "items": binding,
		"limit": obj{"type": "integer", "minimum": 1, "maximum": workflows.MaxIterations},
		"with":  bindings, "destination": ref("RecordId"),
		"seconds":  obj{"type": "integer", "minimum": 1, "maximum": 31536000},
		"assignee": binding, "form": ref("WorkflowParameters"),
	}, "kind")
	node["description"] = "A single command can stand alone. In a larger process every non-end node needs next. Conditions and approvals also need else. Use one command for command and up to 32 database commands for compound-command. A foreach invokes process with a bounded collection. HTTP uses an existing destination ID."
	trigger := object(obj{
		"events":    list(enum("create", "update", "restore", "delete", "task_assigned", "task_completed", "task_cancelled", "task_reopened", "task_rescheduled")),
		"dateField": text, "cron": text, "zone": text, "pipeline": flag,
		"webhookKey": obj{"$ref": "#/components/schemas/RecordId", "description": "Dedicated integration key ID authorized to start this process. Never send its bearer secret in a definition."},
	})
	definition := object(obj{
		"label": text, "object": text, "scope": enum("", "object", "record", "selection"),
		"placements": obj{"type": "array", "items": enum("button", "api"), "uniqueItems": true},
		"parameters": ref("WorkflowParameters"), "trigger": trigger, "start": text,
		"nodes":            obj{"type": "object", "propertyNames": key, "maxProperties": workflows.MaxNodes, "additionalProperties": ref("WorkflowNode")},
		"suppressTriggers": flag, "compensation": key,
	}, "label", "object", "scope", "start", "nodes")
	definition["description"] = "A draft can be incomplete. Publishing checks the graph, field bindings, input types, trigger compatibility, child versions and configured HTTP destinations."
	answer := object(obj{"node": key, "values": obj{"type": "object", "propertyNames": key}}, "node", "values")
	answer["description"] = "Submit the pending node and values declared by its form. Approval requires the boolean approved."
	answer["examples"] = []any{obj{"node": "review", "values": obj{"approved": true}}}
	return map[string]obj{
		"WorkflowBinding": {"oneOf": []any{
			object(obj{"ref": text}, "ref"), object(obj{"literal": obj{}}, "literal"), object(obj{"expression": text}, "expression"),
		}, "description": "A frame reference, typed JSON literal or expression. Only outputs available along every incoming path are in scope."},
		"WorkflowCommand": command, "WorkflowNode": node, "WorkflowDefinition": definition,
		"WorkflowDraft":   object(obj{"revision": ref("RecordVersion"), "published": revision, "definition": ref("WorkflowDefinition")}, "revision", "published", "definition"),
		"SaveWorkflow":    object(obj{"revision": revision, "definition": ref("WorkflowDefinition")}, "revision", "definition"),
		"PublishWorkflow": object(obj{"revision": ref("RecordVersion"), "active": flag}, "revision", "active"),
		"WorkflowInbox":   object(obj{"items": obj{"type": "array", "maxItems": records.MaxRequestRecords, "items": ref("WorkflowRun")}}, "items"),
		"WorkflowAnswer":  answer,
	}
}
