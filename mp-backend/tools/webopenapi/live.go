package main

import "maps"

const historyEndpoint = "/records/{object}/{id}/history"

func liveEndpoints() []endpoint {
	return []endpoint{
		{"GET", "/live", "Follow a card, table window or change notifications over WebSocket", "101", ""},
		{"POST", "/live/snapshot", "Read an authorized card or table window without WebSocket", "200", "LiveSnapshot"},
		{"GET", historyEndpoint, "Read authorized record history, newest first", "200", ""},
		{"GET", "/admin/audit", "List authorized record history across objects with audit read access", "200", ""},
	}
}

func liveSchemas(recordQuery obj) map[string]obj {
	number := obj{"type": "integer", "minimum": 0, "maximum": 9007199254740991}
	str := obj{"type": "string"}
	boolean := obj{"type": "boolean"}
	object := func(required []string, properties obj) obj {
		return obj{"type": "object", "additionalProperties": false, "required": required, "properties": properties}
	}
	array := func(schema obj) obj { return obj{"type": "array", "items": schema} }
	identity := obj{"type": "string", "format": "uuid"}
	action := obj{"type": "string", "enum": []string{"create", "update", "delete", "restore", "purge"}}
	fields := obj{"object": str, "id": identity, "eventId": number, "version": number, "action": action}
	required := []string{"object", "id", "eventId", "version", "action"}
	history := maps.Clone(fields)
	target := object([]string{"object", "id"}, obj{"object": str, "id": identity, "name": str})
	history["relationChanges"] = obj{"type": "object", "additionalProperties": object([]string{"removed", "added"}, obj{"added": array(target), "removed": array(target), "hiddenBefore": boolean, "hiddenAfter": boolean})}
	history["at"] = obj{"type": "string", "format": "date-time"}
	history["actorId"] = identity
	history["before"], history["after"] = obj{"type": "object"}, obj{"type": "object"}

	// Reuse the HTTP codec's public field definitions, but keep the socket's
	// position and projection rules local to this transport.
	queryFields := recordQuery["properties"].(obj)
	projection := obj{}
	for _, key := range []string{"fields", "relatedFields", "includeAvatar", "includeCover"} {
		projection[key] = queryFields[key]
	}
	names := maps.Clone(projection["fields"].(obj))
	names["description"] = "Required logical fields. An empty array selects no direct values."
	projection["fields"] = names
	window := maps.Clone(projection)
	projection["limit"] = obj{"const": 1}
	for _, key := range []string{"filter", "filterText", "sort", "search", "limit", "includeTotal"} {
		window[key] = queryFields[key]
	}
	cursor := maps.Clone(queryFields["cursor"].(obj))
	cursor["description"] = "Page continuation. The same subscription can keep its current position or advance to its latest nextCursor while changing columns."
	window["cursor"] = cursor
	continuation := maps.Clone(window)
	continuation["cursor"] = queryFields["cursor"]
	continuation["includeRuleStates"] = obj{"const": true, "description": "Use the same display rules as the live list."}
	listPage := object([]string{"fields", "cursor", "includeRuleStates"}, continuation)
	listPage["not"] = obj{"required": []string{"filter", "filterText"}}
	window["watchContinuation"] = obj{"const": true, "description": "On the first page also notify the client to refresh loaded continuations."}
	window["offset"] = obj{"type": "integer", "minimum": 0, "maximum": 2147483647}
	query := object([]string{"fields"}, window)
	query["allOf"] = []any{
		obj{"not": obj{"required": []string{"cursor", "offset"}}},
		obj{"if": obj{"required": []string{"watchContinuation"}}, "then": obj{
			"not": obj{"required": []string{"cursor"}}, "properties": obj{"offset": obj{"const": 0}},
		}},
		obj{"not": obj{"required": []string{"filter", "filterText"}}},
	}
	stream := obj{"type": "integer", "minimum": 1, "maximum": 9007199254740991, "description": "Increasing ID per subscription. Omit for the legacy single subscription connection."}
	snapshot := object([]string{"object", "query"}, obj{"object": str, "id": identity, "query": ref("LiveQuery")})
	subscribe := object([]string{"csrfToken"}, obj{
		"stream": stream, "csrfToken": str, "object": str, "id": identity, "after": number, "query": ref("LiveQuery"),
	})
	subscribe["dependentRequired"] = obj{"id": []string{"object"}, "after": []string{"object"}, "query": []string{"object"}}
	subscribe["not"] = obj{"required": []string{"query", "after"}}
	subscribe["if"] = obj{"required": []string{"id"}}
	subscribe["then"] = obj{"properties": obj{"query": ref("LiveCardQuery")}}

	snapshot["if"], snapshot["then"] = subscribe["if"], subscribe["then"]
	page := object([]string{"items", "nextCursor"}, obj{
		"items":      array(ref("Record")),
		"extend":     array(ref("LiveExtension")),
		"order":      array(ref("RecordId")),
		"nextCursor": obj{"type": "string", "description": "Empty at the end of the windowed result."},
		"total":      obj{"type": "integer", "minimum": 0},
	})
	page["description"] = "Replace items by ID. Extend only adds new keys at the same version. The first page always supplies order. Later pages omit unchanged order. An absent total clears the previous count."
	frame := object([]string{"type", "cursor", "presence"}, obj{
		"stream":    stream,
		"type":      obj{"type": "string", "enum": []string{"ready", "update", "revoked", "resync", "unavailable"}},
		"selection": obj{"type": "integer", "minimum": 1, "description": "Sequence of queries on this subscription, starting at 1."},
		"page":      ref("LivePage"),
		"cursor":    number,
		"changes":   array(ref("LiveChange")),
		"relations": obj{"type": "array", "items": str, "minItems": 1, "uniqueItems": true,
			"description": "Projected card fields with edits to readable linked records. Refresh the affected relation tables even when page is absent."},
		"comments": boolean,
		"personal": boolean,
		"settings": obj{"type": "array", "minItems": 1, "uniqueItems": true,
			"items":       obj{"type": "string", "enum": []string{"theme", "workspace", "layout", "views", "tags", "profile", "tasks", "taskLists"}},
			"description": "Changed workspace collections. Refresh through the authorized HTTP endpoints."},
		"presence": array(object([]string{"userId"}, obj{"userId": identity, "field": str})),
	})
	frame["dependentRequired"] = obj{"page": []string{"selection"}, "relations": []string{"selection"}}
	// Notification-only ready frames have neither a selection nor a page.
	frame["if"] = obj{"properties": obj{"type": obj{"const": "ready"}}, "required": []string{"selection"}}
	frame["then"] = obj{"required": []string{"page"}, "properties": obj{"page": obj{"required": []string{"order"}}}}
	return map[string]obj{
		"LiveSubscribe":    subscribe,
		"LiveSnapshot":     snapshot,
		"LiveUnsubscribe":  object([]string{"stream", "unsubscribe"}, obj{"stream": stream, "unsubscribe": obj{"const": true}}),
		"ListContinuation": listPage,
		"LiveQuery":        query,
		"LiveCardQuery":    object([]string{"fields"}, projection),
		"LiveReselect":     object([]string{"query"}, obj{"stream": stream, "query": ref("LiveQuery")}),
		"LiveFocus":        object([]string{"field"}, obj{"stream": stream, "field": str}),
		"LiveChange":       object(required, fields),
		"LivePage":         page,
		"LiveExtension": object([]string{"id", "version", "values"}, obj{
			"id": ref("RecordId"), "version": ref("RecordVersion"), "values": ref("RecordValues"), "relatedValues": ref("RelatedValues"),
		}),
		"LiveFrame":   frame,
		"HistoryItem": object(append(required, "at", "before", "after"), history),
		"HistoryPage": object([]string{"items"}, obj{"items": array(ref("HistoryItem")), "nextBefore": number}),
	}
}

func liveParameters(r endpoint, params []any, success, op obj) []any {
	switch r.path {
	case "/live/snapshot":
		success["content"] = jsonContent(ref("LiveFrame"))
	case "/live":
		success["description"] = "WebSocket upgrade. Send LiveSubscribe first. The server sends LiveFrame messages."
		op["description"] = "Use the configured Origin and session cookie. Send the first subscription within five seconds. Supply csrfToken on every subscription. Use the same stream ID on all frames of that subscription. Up to 32 active subscriptions share one connection. With query, ready supplies the initial page. Replace the query on the same socket, using LiveCardQuery for a fixed card. Reconnect after a projected resync. Without query, refresh on ready and resync. Only card subscriptions accept focus."
		op["x-websocket"] = obj{
			"subscribe": ref("LiveSubscribe"),
			"input":     obj{"oneOf": []any{ref("LiveSubscribe"), ref("LiveFocus"), ref("LiveReselect"), ref("LiveUnsubscribe")}},
			"output":    ref("LiveFrame"),
		}
	case historyEndpoint, "/admin/audit":
		success["content"] = jsonContent(ref("HistoryPage"))
		keys := []string{"before", "limit", "action", "field", "actorId"}
		if r.path == "/admin/audit" {
			keys = []string{"before", "limit", "action", "object", "recordId", "actorId"}
		}
		for _, k := range keys {
			schema := obj{"type": "string"}
			if k == "recordId" || k == "actorId" {
				schema = ref("RecordId")
			}
			if k == "action" && r.path == "/admin/audit" {
				schema["enum"] = []string{"create", "update", "delete", "restore"}
			}
			if k == "before" || k == "limit" {
				schema = obj{"type": "integer", "minimum": 1, "maximum": 9007199254740991}
			}
			if k == "limit" {
				schema["maximum"] = 100
				schema["default"] = 50
			}
			params = append(params, obj{"name": k, "in": "query", "schema": schema})
		}
	}
	return params
}
