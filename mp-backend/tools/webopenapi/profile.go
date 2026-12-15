package main

import "mpcrm/internal/iam"

func profileEndpoints() []endpoint {
	return []endpoint{
		{"GET", "/profile", "Read the signed-in human account profile", "200", ""},
		{"PUT", "/profile", "Update the current display name at a known User version", "200", "ProfileChange"},
		{"POST", "/admin/iam/invitations", "Issue a one-use registration link as an administrator", "201", "InvitationRequest"},
	}
}

func profileSchemas() map[string]obj {
	login := obj{"type": "string", "minLength": 1, "description": "Account login. Older accounts may use an email address as their login."}
	email := obj{"type": "string", "format": "email", "minLength": 1, "maxLength": 254}
	name := obj{"type": "string", "minLength": 1, "maxLength": iam.MaxProfileName, "description": "Display name with no control characters. Leading and trailing whitespace is removed."}
	key := obj{"type": "string", "minLength": 1, "writeOnly": true, "description": "Invitation key from the registration link fragment."}
	version := obj{"type": "integer", "minimum": 1, "format": "int64"}
	object := func(required []string, properties obj) obj {
		return obj{"type": "object", "required": required, "properties": properties, "additionalProperties": false}
	}
	avatarFormat := obj{"enum": []string{"png", "jpeg", "webp"}}
	registration := object([]string{"login", "password"}, obj{
		"login":         obj{"type": "string", "minLength": 1, "description": "Unique username of 8 to 254 ASCII letters, digits, periods or underscores, starting with a letter. Legacy registration without name and email also accepts an email address as login."},
		"name":          name,
		"email":         email,
		"password":      obj{"type": "string", "minLength": 14, "maxLength": 1024, "writeOnly": true},
		"invitationKey": key,
	})
	registration["dependentRequired"] = obj{"name": []string{"email"}, "email": []string{"name"}}
	registration["if"] = obj{"required": []string{"email"}}
	registration["then"] = obj{"properties": obj{"login": obj{"not": obj{"pattern": "@"}}}}
	registration["description"] = "Supply both name and email for a profile registration. An invitation fixes the email or, for older invitations, the username. Omit invitationKey only for first administrator setup."
	return map[string]obj{
		"Registration": registration,
		"InvalidRegistration": object([]string{"error"}, obj{
			"error": obj{"const": "invalid_registration"},
			"field": obj{"enum": []string{"login", "password", "name", "email"}},
		}),
		"RegistrationConflict": object([]string{"error", "field"}, obj{
			"error": obj{"const": "registration_conflict"},
			"field": obj{"enum": []string{"login", "email"}},
		}),
		"InvitationPreviewRequest": object([]string{"invitationKey"}, obj{"invitationKey": key}),
		"InvitationTarget": {"oneOf": []obj{
			object([]string{"email"}, obj{"email": email}),
			object([]string{"login"}, obj{"login": login}),
		}},
		"ProfileAvatar": {"allOf": []any{
			ref("ImageValue"),
			obj{"properties": obj{"image": obj{"properties": obj{"format": avatarFormat}}}},
		}},
		"Profile":           object([]string{"subjectId", "login", "name", "version"}, obj{"subjectId": obj{"type": "string", "format": "uuid"}, "login": login, "email": email, "name": obj{"type": "string"}, "version": version}),
		"ProfileChange":     object([]string{"name", "version"}, obj{"version": version, "name": name}),
		"InvitationRequest": object([]string{"login"}, obj{"login": obj{"type": "string", "minLength": 1, "description": "Invitee email address. A username is still accepted for existing clients."}}),
		"IssuedInvitation":  object([]string{"login", "expiresAt", "url"}, obj{"login": login, "expiresAt": obj{"type": "string", "format": "date-time"}, "url": obj{"type": "string", "format": "uri", "description": "Confidential one-time link. Available only in this response."}}),
	}
}

func addRegistrationResponses(r endpoint, success, responses obj) {
	if r.path != "/iam/register" && r.path != "/iam/invitations/preview" {
		return
	}
	responses["503"] = webError("503")
	if r.method == "GET" {
		success["content"] = jsonContent(obj{"type": "object", "required": []string{"firstAdminAvailable"}, "additionalProperties": false,
			"properties": obj{"firstAdminAvailable": obj{"type": "boolean"}}})
		return
	}
	for _, status := range []string{"400", "401", "413", "415"} {
		responses[status] = webError(status)
	}
	forbidden := webError("403")
	responses["403"] = forbidden
	if r.path == "/iam/invitations/preview" {
		success["content"] = jsonContent(ref("InvitationTarget"))
		forbidden["description"] = "invalid_invitation for an unknown, expired or redeemed key, or untrusted_origin."
		return
	}
	forbidden["description"] = "invitation_required, invalid_invitation or untrusted_origin."
	responses["400"] = obj{"description": "Invalid registration input", "content": jsonContent(ref("InvalidRegistration"))}
	responses["409"] = obj{"description": "The requested login or email is already in use", "content": jsonContent(ref("RegistrationConflict"))}
}
