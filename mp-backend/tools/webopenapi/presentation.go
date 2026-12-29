package main

import (
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
)

func presentationEndpoints() []endpoint {
	return []endpoint{
		{"POST", "/presentation/kanban", "Read independent ordered columns and full counts", "200", "BoardQuery"},
		{"POST", "/presentation/calendar", "Read overlapping events for a local range across sources", "200", "CalendarQuery"},
		{"POST", "/presentation/analytics", "Read a chart, metric, record list or activity stream", "200", "DatasetQuery"},
		{"POST", "/presentation/kanban/move", "Change a group, adjust a shared position or commit both in one transaction.", "200", "BoardMove"},
		{"POST", "/presentation/calendar/move", "Move or resize an event with an exclusive end", "200", "CalendarMove"},
	}
}

func presentationParameters(r endpoint, params []any, success, responses obj) []any {
	var response string
	switch r.path {
	case "/presentation/kanban":
		response = "BoardPage"
	case "/presentation/calendar":
		response = "CalendarPage"
	case "/presentation/analytics":
		response = "DatasetPage"
	case "/presentation/kanban/move", "/presentation/calendar/move":
		response = "Record"
		params = append(params, obj{"name": "Idempotency-Key", "in": "header", "required": true, "schema": obj{"type": "string", "pattern": "^[ -~]{1,128}$"}})
	default:
		return params
	}
	success["content"] = jsonContent(ref(response))
	for _, code := range []string{"400", "401", "403", "404", "409", "413", "415", "503"} {
		responses[code] = webError(code)
	}
	return params
}

func presentationSchemas() map[string]obj {
	object := func(props obj, required ...string) obj {
		s := obj{"type": "object", "properties": props, "additionalProperties": false}
		if len(required) > 0 {
			s["required"] = required
		}
		return s
	}
	list := func(item obj, min, max int) obj {
		return obj{"type": "array", "minItems": min, "maxItems": max, "items": item}
	}
	text := obj{"type": "string", "minLength": 1}
	date := obj{"type": "string", "format": "date", "pattern": "^[0-9]{4}-[0-9]{2}-[0-9]{2}$"}
	id := obj{"type": "integer", "minimum": 0, "maximum": records.MaxSafeInteger}
	scalar := obj{"type": []string{"string", "integer", "boolean", "null"}}
	position := obj{"type": "string", "minLength": 1, "maxLength": 65536}
	query := func(needFields bool, forbidden ...string) obj {
		props := obj{"countOnly": obj{"const": false}}
		for _, k := range append(forbidden, "source", "candidateField") {
			props[k] = false
			if k == "includeTotal" {
				props[k] = obj{"const": false}
			}
		}
		extra := obj{"type": "object", "properties": props}
		if needFields {
			extra["required"] = []string{"fields"}
		}
		return obj{"allOf": []any{ref("RecordQuery"), extra}}
	}
	scope := object(obj{"objects": obj{"type": "array", "items": text, "minItems": 1}, "revision": text, "acl": id, "cursor": id}, "objects", "revision", "acl", "cursor")
	membersOf := object(obj{
		"object": obj{"type": "string", "pattern": "^[A-Z][A-Za-z0-9]{0,127}$"},
		"id":     ref("RecordId"), "version": obj{"type": "integer", "minimum": 1, "maximum": records.MaxSafeInteger},
		"field": obj{"type": "string", "pattern": "^[a-z][A-Za-z0-9]{0,127}$"},
	}, "object", "id", "version", "field")
	membersOf["description"] = "Restrict this selection to readable members of this saved card's plural relation. The requested object selects one target type. A stale card version returns 409. Repeat membersOf unchanged with each cursor."
	option := obj{"type": []string{"string", "null"}, "description": "An enum option key or null for the unassigned column."}
	col := object(obj{"value": option, "cursor": position}, "value")
	board := object(obj{"object": text, "membersOf": membersOf, "groupBy": text, "manual": obj{"type": "boolean"}, "query": query(true, "cursor"), "columns": list(col, 1, presentation.MaxColumns)}, "object", "groupBy", "query", "columns")
	board["description"] = "groupBy must be a filterable single-choice enum, including fields that allow new options. Send columns in display order. Limit applies to each column, with 200 rows in all. Manual order replaces query.sort and returns a boardVersion."
	source := object(obj{"object": text, "membersOf": membersOf, "query": query(false, "sort", "relatedFields"), "startField": text, "endField": text, "titleField": text, "colorField": text,
		"preferRoot": obj{"type": "boolean", "default": false, "description": "Suppress a scheduled record with a readable owning task in its enabled CRM list."}, "allDayField": text, "durationField": text}, "object", "startField")
	calendar := object(obj{"from": date, "to": date, "timeZone": text, "sources": list(source, 1, presentation.MaxSources)}, "from", "to", "timeZone", "sources")
	calendar["description"] = "Local dates [from,to) in the IANA timeZone. Date fields are all-day, datetime fields are instants. Combined page limits must not exceed 200."
	event := object(obj{"source": obj{"type": "integer", "minimum": 0, "maximum": presentation.MaxSources - 1}, "allDay": obj{"type": "boolean"}, "row": ref("Record")}, "source", "row", "allDay")
	continuation := object(obj{"nextCursor": position, "total": id})
	placement := object(obj{"boardVersion": ref("RecordVersion"), "before": ref("RecordId"), "after": ref("RecordId"), "modelRevision": text, "values": obj{"type": "object"}}, "boardVersion")
	placement["not"] = obj{"required": []string{"before", "after"}}
	placement["dependentRequired"] = obj{"modelRevision": []string{"values"}, "values": []string{"modelRevision"}}
	placement["description"] = "Use one visible neighbor in the destination column, or omit both to append. Include modelRevision and values only when changing pipeline stages."
	boardMove := object(obj{"object": text, "id": ref("RecordId"), "version": ref("RecordVersion"), "groupBy": text, "value": option, "orderField": text, "order": obj{"type": []string{"string", "integer"}}, "position": placement,
		"values":         obj{"type": "object", "description": "Additional record edits for an ordinary column change. Omit the grouping and order attributes. Pipeline positions use position.values."},
		"bookingBacklog": obj{"type": "boolean", "description": "Keep a confirmed booking conflict in the task backlog."},
		"rebook":         ref("TaskRebooking"),
		"taskOutcome":    obj{"type": "string", "pattern": `\S`, "description": "Result text when completing a Task in manual order."},
	}, "object", "id", "version", "groupBy", "value")
	boardMove["if"] = obj{"required": []string{"taskOutcome"}}
	boardMove["then"] = obj{"required": []string{"position"}, "properties": obj{
		"object": obj{"const": "Task"}, "groupBy": obj{"const": "status"}, "value": obj{"const": "completed"},
		"position": obj{"not": obj{"required": []string{"modelRevision"}}},
	}}
	boardMove["allOf"] = []obj{
		{"if": obj{"anyOf": []obj{{"required": []string{"bookingBacklog"}}, {"required": []string{"rebook"}}}},
			"then": obj{"required": []string{"position"}, "properties": obj{
				"object": obj{"const": "Task"}, "groupBy": obj{"const": "status"},
				"position": obj{"not": obj{"required": []string{"modelRevision"}}},
			}}},
		{"if": obj{"required": []string{"rebook"}}, "then": obj{"required": []string{"values"}, "properties": obj{
			"bookingBacklog": obj{"const": false}, "values": obj{"required": []string{"assigneeId"}, "properties": obj{"assigneeId": ref("RecordId")}},
		}}},
	}
	boardMove["description"] = "groupBy must be a filterable single-choice enum in both automatic and manual order."
	boardMove["not"] = obj{"required": []string{"position", "orderField"}}
	boardMove["dependentRequired"] = obj{"orderField": []string{"order"}, "order": []string{"orderField"}}
	// Some JSON Schema validators treat format only as an annotation. Keep
	// the branches disjoint even when the validator omits format checks.
	instant := obj{"type": "string", "format": "date-time", "pattern": "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6}0*)?(Z|[+-][0-9]{2}:[0-9]{2})$"}
	timestamp := obj{"oneOf": []any{date, instant}}
	calendarMove := object(obj{"object": text, "id": ref("RecordId"), "version": ref("RecordVersion"), "startField": text, "start": timestamp,
		"endField": text, "end": timestamp, "durationField": text, "dayZone": text}, "object", "id", "version", "startField", "start")
	calendarMove["dependentRequired"] = obj{"endField": []string{"end"}, "durationField": []string{"end"}, "dayZone": []string{"durationField"}}
	calendarMove["dependentSchemas"] = obj{"end": obj{"anyOf": []any{obj{"required": []string{"endField"}}, obj{"required": []string{"durationField"}}}}}
	measure := obj{"oneOf": []any{
		object(obj{"op": obj{"const": "count"}, "field": text}, "op"),
		object(obj{"op": obj{"enum": []string{"sum", "avg", "min", "max"}}, "field": text}, "op", "field"),
	}}
	measures := list(measure, 1, presentation.MaxMeasures)
	grouping := list(text, 1, presentation.MaxDimensions)
	grouping["uniqueItems"] = true
	criteria := query(false, "cursor", "sort", "limit", "fields", "relatedFields", "includeTotal")
	pipelineMetric := object(obj{
		"operation": obj{"enum": []string{"stage_duration_avg", "stage_duration_total", "transition_count"}},
		"field":     text, "pipeline": text, "stage": text, "from": instant, "to": instant,
	}, "operation", "field")
	pipelineMetric["description"] = "Use a pipeline key for multiple graphs. Restrict visits by entry instant in [from,to). A chart groups by destination stage."
	// Both scopes refine the ordinary selection. Combining them is not
	// part of the membership endpoint contract.
	dataset := obj{"not": obj{"required": []string{"membersOf", "recordId"}}, "oneOf": []any{
		object(obj{"object": text, "recordId": ref("RecordId"), "kind": obj{"enum": []string{"metric", "chart"}}, "query": criteria, "pipelineMetric": pipelineMetric}, "object", "kind", "pipelineMetric"),
		object(obj{"object": text, "recordId": ref("RecordId"), "kind": obj{"const": "chart"}, "query": criteria, "measures": measures, "groupBy": grouping, "membersOf": membersOf}, "object", "kind", "groupBy", "measures"),
		object(obj{"object": text, "recordId": ref("RecordId"), "kind": obj{"const": "metric"}, "query": criteria, "measures": measures, "membersOf": membersOf}, "object", "kind", "measures"),
		object(obj{"object": text, "recordId": ref("RecordId"), "kind": obj{"const": "records"}, "query": query(true), "membersOf": membersOf}, "object", "kind", "query"),
		object(obj{"object": text, "recordId": ref("RecordId"), "kind": obj{"const": "activity"}, "query": query(false, "cursor", "sort", "fields", "relatedFields", "includeTotal"), "before": obj{"type": "integer", "minimum": 1, "maximum": records.MaxSafeInteger}}, "object", "kind"),
	}}
	change := object(obj{"eventId": id, "id": ref("RecordId"), "object": text, "version": ref("RecordVersion"), "action": text, "at": obj{"type": "string", "format": "date-time"}}, "eventId", "id", "object", "version", "action", "at")
	activity := object(obj{"items": list(change, 0, records.MaxRequestRecords), "nextBefore": id}, "items")
	group := object(obj{"keys": list(scalar, 0, presentation.MaxDimensions), "values": list(scalar, 1, presentation.MaxMeasures), "drilldown": ref("RecordQuery")}, "keys", "values", "drilldown")
	group["description"] = "Keys and measures follow the supplied order. Counts are integers. Numeric totals, averages and extrema are exact decimal strings. Pass drilldown with the desired fields to the table query."
	visits := object(obj{"keys": list(text, 0, 1), "values": list(scalar, 1, 1)}, "keys", "values")
	visits["description"] = "History aggregate across visits with an optional stage key. Durations are decimal seconds. No ordinary record drilldown."
	total := object(obj{"keys": list(scalar, 0, 0), "values": list(scalar, 1, presentation.MaxMeasures)}, "keys", "values")
	total["description"] = "A metric with membersOf or recordId has no ordinary table drilldown."
	cardGroup := object(obj{"keys": list(scalar, 1, presentation.MaxDimensions), "values": list(scalar, 1, presentation.MaxMeasures)}, "keys", "values")
	cardGroup["description"] = "A chart restricted to membersOf or recordId has no ordinary table drilldown. A recordId restriction gives at most one group."
	return map[string]obj{
		"PresentationScope": scope, "BoardQuery": board, "CalendarQuery": calendar, "DatasetQuery": dataset, "CalendarMove": calendarMove, "BoardMove": boardMove,
		"BoardPage":    object(obj{"scope": ref("PresentationScope"), "boardVersion": ref("RecordVersion"), "columns": list(ref("QueryPage"), 1, presentation.MaxColumns)}, "scope", "columns"),
		"CalendarPage": object(obj{"scope": ref("PresentationScope"), "sources": list(continuation, 1, presentation.MaxSources), "items": list(event, 0, records.MaxRequestRecords)}, "scope", "sources", "items"),
		"DatasetPage": {"oneOf": []any{
			object(obj{"scope": ref("PresentationScope"), "records": ref("QueryPage")}, "scope", "records"),
			object(obj{"scope": ref("PresentationScope"), "activity": activity}, "scope", "activity"),
			object(obj{"scope": ref("PresentationScope"), "groups": list(group, 0, records.MaxRequestRecords)}, "scope", "groups"),
			object(obj{"scope": ref("PresentationScope"), "groups": list(total, 1, 1)}, "scope", "groups"),
			object(obj{"scope": ref("PresentationScope"), "groups": list(cardGroup, 1, records.MaxRequestRecords)}, "scope", "groups"),
			object(obj{"scope": ref("PresentationScope"), "groups": list(visits, 0, records.MaxRequestRecords), "historyAvailable": obj{"type": "boolean"}, "historyComplete": obj{"type": "boolean"}}, "scope", "groups", "historyAvailable", "historyComplete"),
		}},
	}
}
