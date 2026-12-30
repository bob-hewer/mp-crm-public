package main

import (
	"strings"

	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
)

func planningEndpoints() []endpoint {
	return []endpoint{
		{"POST", "/planning/availability", "Find shared free intervals without holding capacity", "200", "ResourceAvailability"},
		{"POST", "/planning/calendar", "Page authorized occupancies overlapping a time range", "200", "ResourceCalendar"},
		{"POST", "/planning/backlog", "Page open or in-progress tasks awaiting a booking, including those with requested dates", "200", "ResourceBacklog"},
		{"POST", "/planning/assignments", "Read the accessible reservation linked to a task", "200", "ResourceAssignments"},
		{"POST", "/planning/reservations/create", "Book resources and schedule an optional task atomically", "201", "ReservationCreate"},
		{"POST", "/planning/reservations/change", "Replace all allocations of a versioned booking", "200", "ReservationChange"},
		{"POST", "/planning/reservations/release", "Release a booking and unschedule its active task", "204", "ReservationRelease"},
	}
}

func planningParameters(r endpoint, params []any, success, responses obj) []any {
	if !strings.HasPrefix(r.path, "/planning/") {
		return params
	}
	if strings.HasPrefix(r.path, "/planning/reservations/") {
		params = append(params, obj{"name": "Idempotency-Key", "in": "header", "required": true, "schema": obj{"type": "string", "pattern": "^[ -~]{1,128}$"}})
		if r.path != "/planning/reservations/release" {
			success["content"] = jsonContent(ref("Record"))
		}
	} else if r.path == "/planning/availability" {
		success["content"] = jsonContent(obj{"type": "array", "items": ref("ResourceInterval")})
	} else {
		success["content"] = jsonContent(ref("QueryPage"))
	}
	for _, code := range []string{"400", "401", "403", "404", "409", "413", "415", "503"} {
		responses[code] = webError(code)
	}
	return params
}

func planningSchemas() map[string]obj {
	object := func(props obj, required ...string) obj {
		schema := obj{"type": "object", "properties": props, "additionalProperties": false}
		if len(required) != 0 {
			schema["required"] = required
		}
		return schema
	}
	list := func(item obj) obj {
		return obj{"type": "array", "minItems": 1, "maxItems": planning.MaxAllocations, "items": item}
	}
	instant := obj{"type": "string", "format": "date-time", "pattern": "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6}0*)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$"}
	interval := object(obj{"start": instant, "end": instant}, "start", "end")
	interval["description"] = "Half-open [start,end), at most 366 days. Specify the UTC offset at each endpoint."
	id, version := ref("RecordId"), ref("RecordVersion")
	text := obj{"type": "string", "minLength": 1}
	quantity := obj{"type": "integer", "minimum": 1, "maximum": planning.MaxQuantity}
	requirement := object(obj{"resourceId": id, "quantity": quantity}, "resourceId", "quantity")
	allocation := object(obj{"resourceId": id, "resourceVersion": version, "quantity": quantity, "window": ref("ResourceInterval")}, "resourceId", "resourceVersion", "quantity")
	allocation["description"] = "At most one allocation per resource. Omit window for the entire booking. A shorter window must fit inside the booking."
	limit := obj{"type": "integer", "minimum": 1, "maximum": records.MaxRequestRecords, "default": records.DefaultPageSize}
	resources := list(id)
	resources["uniqueItems"] = true
	availability := object(obj{"bookingId": id, "bookingVersion": version, "start": instant, "end": instant, "durationSeconds": obj{"type": "integer", "minimum": 1, "maximum": int64(planning.MaxRange.Seconds())}, "requirements": list(requirement)}, "start", "end", "durationSeconds", "requirements")
	availability["dependentRequired"] = obj{"bookingId": []string{"bookingVersion"}, "bookingVersion": []string{"bookingId"}}
	backlog := object(obj{"cursor": text, "limit": limit, "sourceObject": obj{"type": "string", "pattern": "^[A-Z][A-Za-z0-9]{0,127}$"}, "listId": id})
	backlog["not"] = obj{"required": []string{"sourceObject", "listId"}}
	backlog["description"] = "Select one enabled CRM source or task list. Omit both selectors for the entire authorized backlog."
	change := func(edit bool) obj {
		props := obj{"name": text, "start": instant, "end": instant, "taskId": id, "taskVersion": version, "performerId": id, "taskStatus": obj{"enum": []string{"open", "in_progress"}}, "allocations": list(allocation)}
		required := []string{"name", "start", "end", "allocations"}
		if edit {
			props["id"], props["version"] = id, version
			props["keepAssignee"] = obj{"const": true, "description": "Disable synchronization without clearing the current assignee."}
			required = append(required, "id", "version")
		}
		schema := object(props, required...)
		dependencies := obj{"taskId": []string{"taskVersion"}, "taskVersion": []string{"taskId"}, "performerId": []string{"taskId"}, "taskStatus": []string{"taskId"}}
		if edit {
			dependencies["keepAssignee"] = []string{"taskId"}
			schema["not"] = obj{"required": []string{"keepAssignee", "performerId"}}
		}
		schema["dependentRequired"] = dependencies
		schema["description"] = "Task links are fixed on creation. A performer is a person resource allocated for the entire interval with a linked user."
		return schema
	}
	return map[string]obj{
		"ResourceInterval":     interval,
		"ResourceAvailability": availability,
		"ResourceCalendar":     object(obj{"resourceIds": resources, "start": instant, "end": instant, "cursor": text, "limit": limit}, "resourceIds", "start", "end"),
		"ResourceBacklog":      backlog,
		"ResourceAssignments":  object(obj{"taskId": id}, "taskId"),
		"ReservationCreate":    change(false),
		"ReservationChange":    change(true),
		"ReservationRelease":   object(obj{"id": id, "version": version, "taskVersion": version}, "id", "version"),
	}
}
