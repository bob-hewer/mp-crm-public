package main

func credentialEndpoints() []endpoint {
	return []endpoint{
		{"POST", "/iam/password/change", "Verify the current password, change it and revoke all sessions", "204", "PasswordChange"},
		{"POST", "/iam/password/reset", "Redeem an administrator-issued key and revoke all sessions", "204", "PasswordReset"},
		{"POST", "/iam/session/rotate", "Replace this session cookie and CSRF token without restarting its lifetime", "200", "SessionRotation"},
		{"POST", "/iam/sessions/revoke", "Revoke all sessions of the current account, including this one", "204", ""},
		{"POST", "/admin/iam/accounts/{id}/block", "Block or unblock another human account", "204", "AccountBlock"},
		{"POST", "/admin/iam/accounts/{id}/password-reset", "Issue a one-use password reset authorization for another human account", "201", ""},
	}
}

func rememberMe() obj {
	return obj{"type": "boolean", "default": false, "description": "Persist this cookie until the server-issued session deadline."}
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
	return map[string]obj{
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
	if r.path == "/iam/login" || r.path == "/iam/login/challenge" || r.path == "/iam/password/change" {
		responses["429"] = webError("429")
	}
	if r.path == "/admin/iam/accounts/{id}/password-reset" || r.path == "/admin/iam/accounts/{id}/block" {
		responses["404"] = webError("404")
	}
}
