package main

import "mpcrm/internal/core/push"

func pushEndpoints() []endpoint {
	return []endpoint{
		{"GET", "/notifications/push/config", "Read the installation VAPID public key", "200", ""},
		{"PUT", "/notifications/push/subscription", "Register this browser for inbox wake-ups", "204", "PushSubscription"},
		{"DELETE", "/notifications/push/subscription", "Remove this browser from the current account", "204", "PushEndpoint"},
		{"POST", "/notifications/push/subscription/status", "Check this browser for the current account", "200", "PushEndpoint"},
	}
}

func pushSchemas() map[string]obj {
	endpoint := obj{"type": "string", "format": "uri", "maxLength": push.MaxEndpointBytes, "description": "HTTPS capability URL on a supported browser push service."}
	object := func(required []string, properties obj) obj {
		return obj{"type": "object", "required": required, "properties": properties, "additionalProperties": false}
	}
	keys := object([]string{"auth", "p256dh"}, obj{
		"auth":   obj{"type": "string", "description": "Base64url-encoded 16-byte authentication secret."},
		"p256dh": obj{"type": "string", "description": "Base64url-encoded uncompressed P-256 public key."},
	})
	return map[string]obj{
		"PushConfig":   object([]string{"publicKey"}, obj{"publicKey": obj{"type": "string", "description": "Base64url VAPID key for PushManager.subscribe."}}),
		"PushEndpoint": object([]string{"endpoint"}, obj{"endpoint": endpoint}),
		"PushSubscription": object([]string{"endpoint", "keys"}, obj{"endpoint": endpoint, "keys": keys,
			"expirationTime": obj{"type": []string{"integer", "null"}, "minimum": 1, "maximum": 9007199254740991, "description": "Future Unix time in milliseconds or null if unknown."}}),
		"PushStatus": object([]string{"enabled"}, obj{"enabled": obj{"type": "boolean"}}),
	}
}

func addPushSuccess(r endpoint, success obj) {
	switch r.path {
	case "/notifications/push/config":
		success["content"] = jsonContent(ref("PushConfig"))
	case "/notifications/push/subscription/status":
		success["content"] = jsonContent(ref("PushStatus"))
	}
}
