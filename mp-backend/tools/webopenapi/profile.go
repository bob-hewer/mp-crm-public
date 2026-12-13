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
	login := obj{"type": "string", "minLength": 1, "description": "Account login accepted by registration."}
	version := obj{"type": "integer", "minimum": 1, "format": "int64"}
	object := func(required []string, properties obj) obj {
		return obj{"type": "object", "required": required, "properties": properties, "additionalProperties": false}
	}
	avatarFormat := obj{"enum": []string{"png", "jpeg", "webp"}}
	return map[string]obj{
		"ProfileAvatar": {"allOf": []any{
			ref("ImageValue"),
			obj{"properties": obj{"image": obj{"properties": obj{"format": avatarFormat}}}},
		}},
		"Profile":           object([]string{"subjectId", "login", "name", "version"}, obj{"subjectId": obj{"type": "string", "format": "uuid"}, "login": login, "name": obj{"type": "string"}, "version": version}),
		"ProfileChange":     object([]string{"name", "version"}, obj{"version": version, "name": obj{"type": "string", "minLength": 1, "maxLength": iam.MaxProfileName, "description": "Display name with no control characters. Leading and trailing whitespace is removed."}}),
		"InvitationRequest": object([]string{"login"}, obj{"login": login}),
		"IssuedInvitation":  object([]string{"login", "expiresAt", "url"}, obj{"login": login, "expiresAt": obj{"type": "string", "format": "date-time"}, "url": obj{"type": "string", "format": "uri", "description": "Confidential one-time link. Available only in this response."}}),
	}
}
