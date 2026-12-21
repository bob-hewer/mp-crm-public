package main

import (
	"fmt"
	"maps"

	"mpcrm/internal/core/records"
)

const commentPath = "/records/{object}/{id}/comments"

func collaborationEndpoints() []endpoint {
	return []endpoint{
		{"GET", commentPath, "Read the current discussion, newest first", "200", ""},
		{"POST", commentPath, "Post a comment or reply, retry using the same comment ID", "201", "CommentInput"},
		{"PUT", "/records/{object}/{id}/favorite", "Add to the current account's favorites", "204", ""},
		{"DELETE", "/records/{object}/{id}/favorite", "Remove from the current account's favorites", "204", ""},
		{"GET", "/favorites", "List accessible favorites", "200", ""},
		{"GET", "/notifications", "Read the current account's visible inbox and unread count", "200", ""},
		{"POST", "/notifications/{id}/read", "Mark one visible notification as read", "204", ""},
		{"POST", "/notifications/{id}/dismiss", "Dismiss a visible notification", "204", ""},
		{"POST", "/notifications/read-all", "Mark visible notifications as read, optionally by category", "204", ""},
	}
}

func notificationCategory() obj {
	return obj{"type": "string", "enum": []records.NotificationCategory{records.Mention, records.Reply, records.FavoriteChange, records.TaskAssignment, records.TaskReminder, records.TaskDigest, records.WebhookDisabled}}
}

func collaborationSchemas() map[string]obj {
	uuid := obj{"type": "string", "format": "uuid"}
	at := obj{"type": "string", "format": "date-time"}
	ids := func(max int) obj { return obj{"type": "array", "maxItems": max, "items": uuid, "uniqueItems": true} }
	object := func(props obj, required ...string) obj {
		return obj{"type": "object", "properties": props, "required": required, "additionalProperties": false}
	}
	page := func(item string) obj {
		return object(obj{"items": obj{"type": "array", "items": ref(item)}, "nextCursor": obj{"type": "string"}}, "items")
	}
	flag := obj{"type": "boolean"}
	span := object(obj{
		"from": obj{"type": "integer", "minimum": 0}, "to": obj{"type": "integer", "minimum": 1},
		"bold": flag, "italic": flag, "strike": flag, "code": flag,
		"href": obj{"type": "string", "format": "uri", "minLength": 1, "maxLength": records.MaxCommentHrefBytes,
			"description": fmt.Sprintf("Absolute HTTP(S) URL with a host, up to %d UTF-8 bytes. Credentials, whitespace, control characters and backslashes are forbidden.", records.MaxCommentHrefBytes)},
	}, "from", "to")
	enabled := func(key string) obj {
		return obj{"required": []string{key}, "properties": obj{key: obj{"const": true}}}
	}
	span["oneOf"] = []obj{enabled("code"), {"anyOf": []obj{enabled("bold"), enabled("italic"), enabled("strike"), {"required": []string{"href"}}}}}
	input := obj{
		"id": uuid, "text": obj{"type": "string", "description": "Plain text up to 16384 UTF-8 bytes. Nonblank text or a staged attachment is required."},
		"format": obj{"type": "array", "maxItems": records.MaxCommentSpans, "items": ref("CommentSpan"),
			"description": fmt.Sprintf("Ordered, nonempty, nonoverlapping [from, to) ranges in Unicode code points of text. Code is exclusive. Links total at most %d UTF-8 bytes.", records.MaxCommentLinksBytes)},
		"replyTo": uuid, "mentions": ids(records.MaxMentions), "attachments": ids(records.MaxCommentAttachments),
	}
	comment := maps.Clone(input)
	comment["authorId"] = uuid
	comment["createdAt"] = at
	comment["version"] = ref("RecordVersion")
	comment["canEdit"], comment["canDelete"], comment["deleted"] = flag, flag, flag
	commentPage := page("Comment")
	for _, name := range []string{"canComment", "canAttach"} {
		commentPage["properties"].(obj)[name] = flag
	}
	commentPage["required"] = []string{"items", "canComment", "canAttach"}
	favorite := obj{"recordId": uuid, "object": obj{"type": "string"}, "createdAt": at}
	notification := maps.Clone(favorite)
	notification["id"] = uuid
	notification["category"] = notificationCategory()
	notification["commentId"] = uuid
	notification["readAt"] = at
	webhook := object(obj{"id": uuid, "category": obj{"const": records.WebhookDisabled}, "webhookId": uuid, "webhookLabel": obj{"type": "string"}, "createdAt": at, "readAt": at}, "id", "category", "webhookId", "webhookLabel", "createdAt")
	inbox := page("Notification")
	inbox["properties"].(obj)["unread"] = obj{"type": "integer", "minimum": 0, "description": "Unread entries across all visible pages for the selected category."}
	inbox["required"] = []string{"items", "unread"}
	return map[string]obj{
		"CommentSpan":  span,
		"CommentInput": object(input, "id"),
		"Comment":      object(comment, "id", "text", "createdAt", "version"),
		"CommentPage":  commentPage,
		"Favorite":     object(favorite, "object", "recordId", "createdAt"),
		"FavoritePage": page("Favorite"),
		"Notification": obj{"oneOf": []obj{object(notification, "id", "object", "recordId", "category", "createdAt"), webhook}},
		"Inbox":        inbox,
	}
}

func addCollaborationSuccess(r endpoint, success obj) {
	switch r.path {
	case commentPath:
		schema := "CommentPage"
		if r.method == "POST" {
			schema = "Comment"
		}
		success["content"] = jsonContent(ref(schema))
	case "/favorites":
		success["content"] = jsonContent(ref("FavoritePage"))
	case "/notifications":
		success["content"] = jsonContent(ref("Inbox"))
	}
}

func addCollaborationParameters(r endpoint, params []any) []any {
	query := func(name string, schema obj) obj { return obj{"name": name, "in": "query", "schema": schema} }
	if r.method == "GET" && (r.path == commentPath || r.path == "/favorites" || r.path == "/notifications") {
		params = append(params, query("limit", obj{"type": "integer", "minimum": 1, "maximum": records.MaxCollaborationPage, "default": 50}), query("before", obj{"type": "string", "description": "Pass the previous nextCursor unchanged."}))
	}
	if r.path == "/notifications" || r.path == "/notifications/read-all" {
		params = append(params, query("category", notificationCategory()))
	}
	return params
}
