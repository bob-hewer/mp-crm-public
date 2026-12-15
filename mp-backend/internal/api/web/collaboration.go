package web

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

type Collaboration interface {
	Comments(context.Context, iam.Principal, records.Ref, string, int) (records.CollaborationPage[records.Comment], error)
	PostComment(context.Context, iam.Principal, records.Ref, records.CommentInput) (records.Comment, error)
	SetFavorite(context.Context, iam.Principal, records.Ref, bool) error
	Favorites(context.Context, iam.Principal, string, int) (records.CollaborationPage[records.Favorite], error)
	Notifications(context.Context, iam.Principal, records.NotificationCategory, string, int) (records.Inbox, error)
	AcknowledgeNotification(context.Context, iam.Principal, string, bool) error
	ReadAllNotifications(context.Context, iam.Principal, records.NotificationCategory) error
	CollaborationCursors(context.Context, iam.Principal, records.Ref) (string, int64, error)
}

func (rt *Router) collaborationRoute(path string) (string, http.HandlerFunc, bool) {
	var ref records.Ref
	var action, method, id string
	switch path {
	case "/favorites", "/notifications":
		action, method = path[1:], "GET"
	case "/notifications/read-all":
		action, method = "read-all", "POST"
	default:
		parts := strings.Split(path, "/")
		switch {
		case len(parts) == 5 && parts[1] == "records" && metadata.ValidObjectKey(parts[2]) && records.ValidID(parts[3]):
			ref = records.Ref{Object: parts[2], ID: parts[3]}
			action = parts[4]
			switch action {
			case "comments":
				method = "GET, POST"
			case "favorite":
				method = "PUT, DELETE"
			}
		case len(parts) == 4 && parts[1] == "notifications" && records.ValidID(parts[2]) && (parts[3] == "read" || parts[3] == "dismiss"):
			id, action, method = parts[2], parts[3], "POST"
		}
	}
	if method == "" {
		return "", nil, false
	}
	return method, rt.sessionAction(func(w http.ResponseWriter, r *http.Request, p iam.Principal) {
		rt.serveCollaboration(w, r, p, action, ref, id)
	}), true
}

func collaborationError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, iam.ErrInvalidCredential):
		iamError(w, err)
	case errors.Is(err, records.ErrForbidden):
		reject(w, 403, "collaboration_forbidden")
	case errors.Is(err, records.ErrInvalid):
		reject(w, 400, "invalid_collaboration")
	case errors.Is(err, records.ErrNotFound):
		reject(w, 404, "collaboration_not_found")
	case errors.Is(err, records.ErrConflict):
		reject(w, 409, "collaboration_conflict")
	default:
		reject(w, 503, "collaboration_unavailable")
	}
}

func collaborationQuery(r *http.Request, action string) (string, int, records.NotificationCategory, error) {
	// In particular, never turn a category in an unexpected body into
	// an unfiltered read-all operation.
	if (r.Method != http.MethodPost || action != "comments") && r.ContentLength != 0 {
		return "", 0, "", records.ErrInvalid
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return "", 0, "", records.ErrInvalid
	}
	for key, values := range q {
		validPage := r.Method == "GET" && (key == "limit" || key == "before")
		validCategory := key == "category" && (action == "notifications" || action == "read-all")
		if len(values) != 1 || values[0] == "" || (!validPage && !validCategory) {
			return "", 0, "", records.ErrInvalid
		}
	}
	limit := 50
	if q.Has("limit") {
		limit, err = strconv.Atoi(q.Get("limit"))
	}
	category := records.NotificationCategory(q.Get("category"))
	if err != nil || limit < 1 || limit > records.MaxCollaborationPage || (category != "" && !category.Valid()) {
		return "", 0, "", records.ErrInvalid
	}
	return q.Get("before"), limit, category, nil
}

type commentRequest records.CommentInput

// Check exact keys and presence before decoding into Go values. A missing
// start offset and an explicit zero would otherwise be indistinguishable.
func validCommentFormatJSON(raw any) bool {
	spans, ok := raw.([]any)
	if !ok || len(spans) > records.MaxCommentSpans {
		return false
	}
	for _, entry := range spans {
		span, ok := entry.(map[string]any)
		if !ok || span["from"] == nil || span["to"] == nil {
			return false
		}
		for key, value := range span {
			if value == nil {
				return false
			}
			switch key {
			case "from", "to", "bold", "italic", "strike", "code":
			case "href":
				if value == "" {
					return false
				}
			default:
				return false
			}
		}
	}
	return true
}

func (c *commentRequest) UnmarshalJSON(raw []byte) error {
	fields, err := jsonutil.ParseObject(raw)
	if err != nil {
		return records.ErrInvalid
	}
	for key, value := range fields {
		switch key {
		case "format":
			if !validCommentFormatJSON(value) {
				return records.ErrInvalid
			}
		case "id", "text", "replyTo", "mentions", "attachments":
			if value == nil {
				return records.ErrInvalid
			}
		default:
			return records.ErrInvalid
		}
	}
	in := (*records.CommentInput)(c)
	if err := json.Unmarshal(raw, in); err != nil {
		return err
	}
	return in.Validate()
}

func (rt *Router) serveCollaboration(w http.ResponseWriter, r *http.Request, p iam.Principal, action string, ref records.Ref, id string) {
	store := rt.collaboration
	if store == nil {
		collaborationError(w, records.ErrUnavailable)
		return
	}
	before, limit, category, err := collaborationQuery(r, action)
	if err != nil {
		collaborationError(w, err)
		return
	}
	ctx := r.Context()
	var result any
	status := http.StatusOK
	switch action {
	case "comments":
		if r.Method == "POST" {
			var in commentRequest
			if !decodeLimitedBody(w, r, &in, "invalid_collaboration", 128<<10) {
				return
			}
			result, err = store.PostComment(ctx, p, ref, records.CommentInput(in))
			status = http.StatusCreated
		} else {
			result, err = store.Comments(ctx, p, ref, before, limit)
		}
	case "favorite":
		err = store.SetFavorite(ctx, p, ref, r.Method == "PUT")
	case "favorites":
		result, err = store.Favorites(ctx, p, before, limit)
	case "notifications":
		result, err = store.Notifications(ctx, p, category, before, limit)
	case "read", "dismiss":
		err = store.AcknowledgeNotification(ctx, p, id, action == "dismiss")
	case "read-all":
		err = store.ReadAllNotifications(ctx, p, category)
	default:
		err = records.ErrNotFound
	}
	switch {
	case err != nil:
		collaborationError(w, err)
	case result == nil:
		w.WriteHeader(http.StatusNoContent)
	default:
		reply(w, status, result)
	}
}
