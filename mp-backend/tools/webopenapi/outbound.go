package main

import (
	"maps"
	"mpcrm/internal/core/integrations"
	"slices"
)

func webhookEndpoints() []endpoint {
	return []endpoint{
		{"GET", "/admin/outgoing", "List standalone outgoing webhooks and origins available for editing", "200", ""},
		{"POST", "/admin/outgoing", "Create an outgoing webhook without an API key", "201", "CreateOutgoing"},
		{"POST", "/admin/outgoing/preview", "Preview a webhook request with current record access without saving or sending", "200", "PreviewOutgoing"},
		{"POST", "/admin/outgoing/test", "Send one example to every configured recipient, even when disabled", "200", "TestOutgoing"},
		{"GET", "/admin/outgoing/{id}", "Edit a webhook without retrieving private request values", "200", ""},
		{"PUT", "/admin/outgoing/{id}", "Publish a new webhook revision", "200", "EditOutgoing"},
		{"PATCH", "/admin/outgoing/{id}", "Change activation or restore a recipient for new events without changing the publisher", "200", "SwitchOutgoing"},
		{"DELETE", "/admin/outgoing/{id}", "Remove an outgoing webhook", "204", "DeleteOutgoing"},
		{"GET", "/admin/outgoing/{id}/history", "List the latest 50 deliveries per recipient without request or response contents", "200", ""},
		{"GET", "/admin/webhooks", "List outgoing subscriptions for an API key", "200", ""},
		{"POST", "/admin/webhooks", "Subscribe an API key to record events and receive a one-time signing secret", "201", "SubscribeWebhook"},
		{"DELETE", "/admin/webhooks/{id}", "Remove an outgoing subscription", "204", ""},
	}
}

func webhookSchemas() map[string]obj {
	uuid := obj{"type": "string", "format": "uuid"}
	object := obj{"type": "string", "description": "Visible record object with read and read_feed grants for the API user."}
	actions := obj{"type": "array", "uniqueItems": true, "minItems": 1, "maxItems": 4,
		"items": obj{"type": "string", "enum": []string{"create", "update", "delete", "restore"}}}
	schema := func(properties obj) obj {
		return obj{"type": "object", "additionalProperties": false, "required": slices.Sorted(maps.Keys(properties)), "properties": properties}
	}
	origin := obj{"type": "string", "format": "uri", "description": "Public HTTPS origin without the private URL path."}
	return map[string]obj{
		"SubscribeWebhook": schema(obj{"keyId": uuid, "object": object, "actions": actions,
			"endpoint": obj{"type": "string", "format": "uri", "writeOnly": true, "maxLength": integrations.MaxEndpointBytes,
				"description": "HTTPS URL with a lowercase DNS host and implicit port 443. Credentials, query and fragment are forbidden."}}),
		"WebhookSubscription": schema(obj{"id": uuid, "keyId": uuid, "object": object, "actions": actions, "origin": origin}),
		"IssuedWebhook": schema(obj{"id": uuid, "keyId": uuid, "object": object, "actions": actions, "origin": origin,
			"secret": obj{"type": "string", "pattern": "^[A-Za-z0-9_-]{43}$", "description": "One-time base64url encoding of the 32-byte HMAC-SHA256 key. Decode before use."}}),
		"WebhookList": schema(obj{"items": obj{"type": "array", "items": ref("WebhookSubscription"), "maxItems": integrations.MaxSubscriptions}}),
	}
}

func webhookParameters(r endpoint, params []any, success, responses obj) []any {
	if r.path == "/admin/outgoing/preview" || r.path == "/admin/outgoing/test" || r.path == "/admin/outgoing" || r.path == "/admin/outgoing/{id}" || r.path == "/admin/outgoing/{id}/history" {
		for _, code := range []string{"400", "401", "403", "404", "409", "503"} {
			responses[code] = webError(code)
		}
		if r.method != "GET" {
			responses["413"] = webError("413")
			responses["415"] = webError("415")
		}
		switch {
		case r.method == "GET" && r.path == "/admin/outgoing":
			params = append(params,
				obj{"name": "search", "in": "query", "schema": obj{"type": "string", "minLength": 1, "maxLength": 160}},
				obj{"name": "limit", "in": "query", "schema": obj{"type": "integer", "minimum": 1, "maximum": 100, "default": 50}},
				obj{"name": "offset", "in": "query", "schema": obj{"type": "integer", "minimum": 0, "maximum": 1000000, "default": 0}})
			success["content"] = jsonContent(ref("OutgoingPage"))
		case r.path == "/admin/outgoing/preview" || r.path == "/admin/outgoing/test":
			success["content"] = jsonContent(ref("OutgoingExample"))
		case r.path == "/admin/outgoing/{id}/history":
			success["content"] = jsonContent(ref("OutgoingHistory"))
		case r.method != "DELETE":
			if r.method == "GET" {
				params = append(params, obj{"in": "query", "name": "version", "schema": ref("RecordVersion"), "description": "Open a redacted historical publication."})
			}
			success["content"] = jsonContent(ref("OutgoingRule"))
		}
		return params
	}
	if r.path != "/admin/webhooks" && r.path != "/admin/webhooks/{id}" {
		return params
	}
	for _, code := range []string{"400", "401", "403", "503"} {
		responses[code] = webError(code)
	}
	switch r.method {
	case "POST":
		for _, code := range []string{"404", "409", "413", "415"} {
			responses[code] = webError(code)
		}
		success["content"] = jsonContent(ref("IssuedWebhook"))
	case "GET":
		params = append(params, obj{"name": "keyId", "in": "query", "required": true, "schema": obj{"type": "string", "format": "uuid"}})
		success["content"] = jsonContent(ref("WebhookList"))
	}
	return params
}
