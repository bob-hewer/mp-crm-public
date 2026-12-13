package main

import "maps"

const historyEndpoint = "/records/{object}/{id}/history"

func liveEndpoints() []endpoint {
	return []endpoint{{"GET", "/live", "Subscribe to live invalidations using WebSocket", "101", ""}, {"GET", historyEndpoint, "Read authorized record history, newest first", "200", ""}}
}
func liveSchemas() map[string]obj {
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
	history["at"] = obj{"type": "string", "format": "date-time"}
	history["actorId"] = identity
	history["before"], history["after"] = obj{"type": "object"}, obj{"type": "object"}
	return map[string]obj{
		"LiveSubscribe": object([]string{"csrfToken"}, obj{"csrfToken": str, "object": str, "id": identity, "after": number}),
		"LiveFocus":     object([]string{"field"}, obj{"field": str}),
		"LiveChange":    object(required, fields),
		"LiveFrame": object([]string{"type", "cursor", "presence"}, obj{
			"type":   obj{"type": "string", "enum": []string{"ready", "update", "revoked", "resync", "unavailable"}},
			"cursor": number, "changes": array(ref("LiveChange")), "comments": boolean, "personal": boolean,
			"presence": array(object([]string{"userId"}, obj{"userId": identity, "field": str})),
		}),
		"HistoryItem": object(append(required, "at", "before", "after"), history),
		"HistoryPage": object([]string{"items"}, obj{"items": array(ref("HistoryItem")), "nextBefore": number}),
	}
}
func liveParameters(r endpoint, params []any, success, op obj) []any {
	switch r.path {
	case "/live":
		success["description"] = "WebSocket upgrade. First client frame LiveSubscribe, subsequent input LiveFocus. Server sends LiveFrame."
		op["description"] = "Requires the configured Origin and session cookie. Send csrfToken in the first frame within five seconds. Reload authorized data on ready and resync."
		op["x-websocket"] = obj{"subscribe": ref("LiveSubscribe"), "input": ref("LiveFocus"), "output": ref("LiveFrame")}
	case historyEndpoint:
		success["content"] = jsonContent(ref("HistoryPage"))
		for _, k := range []string{"before", "limit", "action", "field", "actorId"} {
			schema := obj{"type": "string"}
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
