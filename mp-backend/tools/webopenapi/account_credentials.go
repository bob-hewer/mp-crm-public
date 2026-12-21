package main

func credentialEndpoints() []endpoint {
	return []endpoint{
		{"POST", "/iam/password/change", "Verify the current password, change it and revoke all sessions", "204", "PasswordChange"},
		{"POST", "/iam/password/reset", "Redeem an administrator-issued key and revoke all sessions", "204", "PasswordReset"},
		{"POST", "/iam/session/rotate", "Replace this session cookie and CSRF token without restarting its lifetime", "200", "SessionRotation"},
		{"POST", "/iam/sessions/revoke", "Revoke all sessions of the current account, including this one", "204", ""},
		{"GET", "/admin/iam/accounts/{id}/administrator", "Read a human account's administrator grant and ACL revision", "200", ""},
		{"PUT", "/admin/iam/accounts/{id}/administrator", "Change a human account's administrator grant while keeping an active administrator", "204", "AdministratorGrant"},
		{"POST", "/admin/iam/accounts/{id}/block", "Block or unblock another human account", "204", "AccountBlock"},
		{"POST", "/admin/iam/accounts/{id}/password-reset", "Issue a one-use password reset authorization for another human account", "201", ""},
	}
}

func rememberMe() obj {
	return obj{"type": "boolean", "default": false, "description": "Persist this cookie until the server-issued session deadline."}
}

func retryAfterSeconds() obj {
	return obj{"type": "integer", "minimum": 1, "description": "Time until another attempt is allowed, rounded up to whole seconds."}
}

func credentialSchemas() map[string]obj {
	object := func(required []string, properties obj) obj {
		s := obj{"type": "object", "properties": properties, "additionalProperties": false}
		if len(required) > 0 {
			s["required"] = required
		}
		return s
	}
	secret := obj{"type": "string", "minLength": 1, "writeOnly": true}
	password := obj{"type": "string", "minLength": 14, "maxLength": 1024, "writeOnly": true}
	throttled := obj{"type": "string", "const": "too_many_login_attempts"}
	return map[string]obj{
		"LoginUnauthorized": object([]string{"error"}, obj{
			"error":             obj{"type": "string", "const": "unauthorized"},
			"remainingAttempts": obj{"type": "integer", "minimum": 1, "maximum": 5, "description": "Smallest number of failures left across applicable limits after this counted failure. Omitted above five or when no failure was counted."},
		}),
		"LoginThrottled": {"oneOf": []any{
			object([]string{"error"}, obj{"error": throttled}),
			object([]string{"error", "retryAfterSeconds"}, obj{"error": throttled, "retryAfterSeconds": retryAfterSeconds()}),
			object([]string{"error", "requiresManualReset"}, obj{"error": throttled, "requiresManualReset": obj{"type": "boolean", "const": true, "description": "The restriction has no automatic expiry."}}),
		}},
		"AdministratorGrant": object([]string{"administrator", "aclRevision"}, obj{
			"administrator": obj{"type": "boolean"},
			"aclRevision":   obj{"type": "integer", "minimum": 1},
		}),
		"AccountBlock":        object([]string{"blocked"}, obj{"blocked": obj{"type": "boolean"}}),
		"PasswordChange":      object([]string{"currentPassword", "newPassword"}, obj{"currentPassword": secret, "newPassword": password}),
		"PasswordReset":       object([]string{"resetKey", "newPassword"}, obj{"resetKey": secret, "newPassword": password}),
		"SessionRotation":     object(nil, obj{"rememberMe": rememberMe()}),
		"SessionCSRF":         object([]string{"csrfToken"}, obj{"csrfToken": obj{"type": "string"}}),
		"IssuedPasswordReset": object([]string{"url", "expiresAt"}, obj{"url": obj{"type": "string", "format": "uri", "description": "Private link whose fragment contains the one-use resetKey."}, "expiresAt": obj{"type": "string", "format": "date-time"}}),
	}
}

func addCredentialResponses(r endpoint, success, responses obj) {
	switch r.path {
	case "/iam/session/rotate", "/iam/login", "/iam/login/challenge":
		success["content"] = jsonContent(ref("SessionCSRF"))
	case "/admin/iam/accounts/{id}/administrator":
		responses["404"] = webError("404")
		if r.method == "GET" {
			success["content"] = jsonContent(ref("AdministratorGrant"))
		} else {
			responses["409"] = webError("409")
		}
	case "/admin/iam/accounts/{id}/password-reset":
		success["content"] = jsonContent(ref("IssuedPasswordReset"))
	case "/iam/password/change", "/iam/password/reset", "/iam/sessions/revoke", "/admin/iam/accounts/{id}/block":
	default:
		return
	}
	for _, code := range []string{"400", "401", "403", "503"} {
		responses[code] = webError(code)
	}
	if r.body != "" {
		responses["413"] = webError("413")
		responses["415"] = webError("415")
	}
	if r.path == "/iam/login" {
		responses["401"] = obj{"description": "Sign-in denied. A counted failure can include the remaining attempts before a restriction.", "content": jsonContent(ref("LoginUnauthorized"))}
	}
	switch r.path {
	case "/iam/login", "/iam/login/challenge":
		responses["429"] = obj{
			"description": "Sign-in restricted. A temporary restriction includes retryAfterSeconds. An indefinite restriction includes requiresManualReset. A concurrent check or busy challenge returns only the error code.",
			"headers":     obj{"Retry-After": obj{"description": "Present only for a temporary restriction. Matches retryAfterSeconds.", "schema": retryAfterSeconds()}},
			"content":     jsonContent(ref("LoginThrottled")),
		}
	case "/iam/password/change":
		responses["429"] = webError("429")
	}
	if r.path == "/admin/iam/accounts/{id}/password-reset" || r.path == "/admin/iam/accounts/{id}/block" {
		responses["404"] = webError("404")
	}
}
