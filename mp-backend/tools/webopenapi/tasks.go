package main

import (
	"strings"

	"mpcrm/internal/core/records"
)

func taskEndpoints() []endpoint {
	return []endpoint{
		{"POST", "/tasks/query", "Page assigned, open, related or all accessible tasks", "200", "TaskQuery"},
		{"POST", "/tasks/preview", "Check a proposed task plan and roll back all changes", "200", "TaskPlan"},
		{"POST", "/tasks/apply", "Apply a versioned set of task edits in one transaction", "200", "TaskPlan"},
		{"POST", "/tasks/seen", "Acknowledge the current user's assignment", "204", "TaskVersion"},
		{"POST", "/tasks/context", "Attach or detach a task to an authorized CRM record", "204", "TaskContext"},
		{"POST", "/tasks/contexts", "Read accessible CRM links and task layout keys", "200", "TaskContexts"},
	}
}

func taskSchemas(recordQuery obj) map[string]obj {
	id := obj{"type": "string", "format": "uuid"}
	version := obj{"type": "integer", "minimum": 1, "maximum": records.MaxSafeInteger}
	object := func(props obj, required ...string) obj {
		return obj{"type": "object", "properties": props, "required": required, "additionalProperties": false}
	}
	text := obj{"type": "string", "minLength": 1}
	link := obj{"oneOf": []obj{id, {"type": "null"}}}
	return map[string]obj{
		"TaskBoardPlacement": {
			"type": "object", "additionalProperties": false, "minProperties": 1,
			"description": "Local choices for the Task.board picker on TaskBoard queries and the Task.assignee picker on User queries. Omit unchanged links and send null to clear a selection. Only a new task draft can supply taskContext, without listId or parentTaskId.",
			"properties": obj{
				"listId": link, "parentTaskId": link, "taskTypeId": link,
				"taskContext": object(obj{"object": text, "id": id}, "object", "id"),
			},
			"dependentSchemas": obj{"taskContext": obj{"properties": obj{"listId": false, "parentTaskId": false}}},
		},
		"TaskVersion":  object(obj{"id": id, "version": version}, "id", "version"),
		"TaskContexts": object(obj{"id": id, "offset": obj{"type": "integer", "minimum": 0, "maximum": 2147483647}}, "id"),
		"TaskContextPage": object(obj{
			"multiple":   obj{"type": "boolean", "description": "Ordinary task references form a collection. Omitted for a protected CRM placement."},
			"items":      obj{"type": "array", "items": object(obj{"id": id, "object": text, "title": text, "removable": obj{"type": "boolean"}}, "id", "object")},
			"canAttach":  obj{"type": "boolean"},
			"scope":      obj{"type": "string", "description": "Readable task workspace on the first page, independent of template availability. One of inbox, list:<UUID> or crm:<object key>."},
			"nextOffset": obj{"type": "integer", "minimum": 1},
			"templates":  object(obj{"compact": text, "detail": text}),
		}, "items"),
		"TaskContext": object(obj{"id": id, "version": version, "object": text, "recordId": id, "remove": obj{"type": "boolean"}}, "id", "version", "object", "recordId", "remove"),
		"TaskQuery": object(obj{
			"sort": obj{"allOf": []any{recordQuery["properties"].(obj)["sort"]},
				"description": "Card order for boardId with groupBy. Omit for manual positions or pass [] for ascending record ID."},
			"filter":        ref("QueryFilter"),
			"search":        obj{"type": "string", "minLength": 1, "maxLength": 256, "description": "Case-insensitive substring of the readable task title. Whitespace alone is invalid."},
			"fields":        obj{"type": "array", "items": text, "uniqueItems": true, "maxItems": 1000, "description": "Logical Task fields. Omit for all readable values, use [] for no direct values."},
			"relatedFields": ref("RelatedFields"),
			"includeAvatar": obj{"type": "boolean", "default": true, "description": "Include authorized avatar thumbnails."},
			"includeCover":  obj{"type": "boolean", "default": false, "description": "Include authorized cover previews."},
			"scope":         obj{"type": "string", "enum": []string{"all", "inbox", "mine", "unassigned", "today", "week", "overdue", "list", "board", "children", "openChildren", "openPredecessors", "subtree", "crm", "context", "card", "root", "digest"}},
			"id":            id,
			"object":        text,
			"boardId":       obj{"oneOf": []any{id, obj{"const": "none"}}, "description": "Restrict any scope except board to a board or to tasks without a board."},
			"groupBy":       obj{"type": "string", "minLength": 1, "description": "Return task column counts and up to limit cards per column, at most 200 cards in total. Use status, an enum field, stage with a board ID, board with boardId none, assignee, start (local weekday), or deadline with deadlineWeek. Include the grouping fields in fields."},
			"measure": object(obj{
				"op":    obj{"enum": []string{"sum", "avg", "min", "max", "count"}},
				"field": obj{"type": "string", "minLength": 1, "description": "Readable scalar Task attribute to reduce across each complete column. Requires groupBy."},
			}, "op", "field"),
			"column":       obj{"type": "string", "minLength": 1, "maxLength": 256, "description": "Request only this column from the same groupBy selection. Pass its nextOffset as offset."},
			"timeZone":     obj{"type": "string", "minLength": 1, "maxLength": 128, "description": "IANA time zone for today, week, deadlineWeek and weekday grouping. Defaults to UTC."},
			"weekStart":    obj{"type": "string", "enum": []string{"monday", "sunday", "today"}, "description": "First day for week and deadlineWeek. Defaults to Monday."},
			"treeSections": obj{"type": "boolean", "default": false, "description": "Return accessible root completion for list children whose parent is on another page. Requires explicit parentTask and status fields without groupBy."},
			"excludeRoots": obj{"type": "boolean", "default": false, "description": "Exclude confirmed record roots before paging a CRM calendar window or its unscheduled backlog (start isNull)."},
			"deadlineWeek": obj{"type": "boolean", "default": false, "description": "Within the selected scope include only readable deadlines in the local week or explicitly empty deadlines."},
			"from":         obj{"type": "string", "format": "date-time", "description": "Inclusive schedule range start. Supply with to, except in today and week."},
			"to":           obj{"type": "string", "format": "date-time", "description": "Exclusive schedule range end."},
			"limit":        obj{"type": "integer", "minimum": 1, "maximum": records.MaxRequestRecords, "default": records.DefaultPageSize},
			"offset":       obj{"type": "integer", "minimum": 0, "maximum": 2147483647},
			"includeTotal": obj{"type": "boolean", "default": false, "description": "Count visible tasks in this scope before pagination."},
		}, "scope"),
		"TaskPlan": object(obj{"changes": obj{"type": "array", "minItems": 1, "maxItems": records.MaxRequestRecords, "items": object(obj{"id": id, "version": version, "rebook": ref("TaskRebooking"), "bookingBacklog": obj{"type": "boolean", "description": "Keep this task’s desired interval without creating an automatic booking."}, "values": obj{"type": "object", "minProperties": 1}}, "id", "version", "values")}}, "changes"),
		"TaskPage": object(obj{
			"acl": obj{"type": "integer", "minimum": 1, "description": "Current access revision for a grouped query."},
			"columns": obj{"type": "array", "description": "Nonempty columns, or the requested column even if empty. Items are in workspace order. A continuation is valid only with the same access and column revisions.", "items": object(obj{
				"id": text, "label": text, "total": obj{"type": "integer", "minimum": 0},
				"aggregate": obj{"type": []string{"string", "integer"}, "description": "The requested column measure. Counts are integers. Numbers and dates use exact strings. Omitted for null results."},
				"occupied":  obj{"type": "boolean", "description": "At least one visible task has an explicit link to this stage."},
				"revision":  text, "nextOffset": obj{"type": "integer", "minimum": 0},
			}, "id", "total", "revision")},
			"items":        obj{"type": "array", "items": ref("Record")},
			"treeSections": obj{"type": "object", "propertyNames": id, "additionalProperties": obj{"type": "boolean"}, "description": "Page task IDs mapped to true for a completed or cancelled root, false otherwise. Only includes children with an accessible parent on another page."},
			"unseen":       obj{"type": "array", "items": id},
			"nextOffset":   obj{"type": "integer", "minimum": 1},
			"total":        obj{"type": "integer", "minimum": 0, "description": "Visible tasks across all pages, returned only for queries with includeTotal set to true."},
		}, "items"),
	}
}

func taskParameters(r endpoint, params []any, success, responses obj) []any {
	if !strings.HasPrefix(r.path, "/tasks/") {
		return params
	}
	if r.path == "/tasks/contexts" {
		success["content"] = jsonContent(ref("TaskContextPage"))
	} else if r.path != "/tasks/seen" && r.path != "/tasks/context" {
		success["content"] = jsonContent(ref("TaskPage"))
	}
	if r.path == "/tasks/apply" {
		params = append(params, obj{"name": "Idempotency-Key", "in": "header", "required": true, "schema": obj{"type": "string", "pattern": "^[ -~]{1,128}$"}})
	}
	for _, code := range []string{"400", "401", "403", "404", "409", "413", "415", "503"} {
		responses[code] = webError(code)
	}
	return params
}
