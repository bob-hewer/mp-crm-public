package recordhttp

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"slices"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

const MaxCommentBody = 128 << 10

type CommentRepository interface {
	Comments(context.Context, iam.Principal, records.Ref, string, int) (records.CollaborationPage[records.Comment], error)
	PostComment(context.Context, iam.Principal, records.Ref, records.CommentInput) (records.Comment, error)
}

func (h *Handler) comments(w http.ResponseWriter, r *http.Request, p iam.Principal, path Route, q url.Values) (Result, error) {
	if !slices.Contains(p.KeyScopes, iam.RecordReadScope) ||
		r.Method == http.MethodPost && !slices.Contains(p.KeyScopes, iam.RecordWriteScope) {
		return Result{}, records.ErrForbidden
	}
	if len(r.Header.Values("Idempotency-Key")) != 0 {
		return Result{}, records.ErrInvalid
	}
	repo, ok := h.Repository.(CommentRepository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	ref := records.Ref{Object: path.Object, ID: path.ID}
	if r.Method == http.MethodPost {
		if len(q) != 0 {
			return Result{}, records.ErrInvalid
		}
		raw, err := readJSONBody(w, r, MaxCommentBody)
		if err != nil {
			return Result{}, err
		}
		var in records.CommentInput
		if err := DecodeComment(raw, &in, false); err != nil {
			return Result{}, records.ErrInvalid
		}
		comment, err := repo.PostComment(r.Context(), p, ref, in)
		return Result{http.StatusCreated, comment}, err
	}
	limit, valid := number(q, "limit", 50, 1, records.MaxCollaborationPage)
	if !valid || !onlyQuery(q, "limit", "before") || !emptyBody(r) ||
		q.Has("before") && (len(q["before"]) != 1 || q.Get("before") == "") {
		return Result{}, records.ErrInvalid
	}
	page, err := repo.Comments(r.Context(), p, ref, q.Get("before"), int(limit))
	return Result{http.StatusOK, page}, err
}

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

// DecodeComment validates the shared comment syntax. Only the browser can
// stage files and accepts an empty replyTo as an omitted optional field.
func DecodeComment(raw []byte, in *records.CommentInput, browser bool) error {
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
		case "attachments":
			if !browser || value == nil {
				return records.ErrInvalid
			}
		case "id", "text", "replyTo", "mentions":
			if value == nil || key == "replyTo" && !browser && value == "" {
				return records.ErrInvalid
			}
		default:
			return records.ErrInvalid
		}
	}
	if err := json.Unmarshal(raw, in); err != nil {
		return err
	}
	return in.Validate()
}
