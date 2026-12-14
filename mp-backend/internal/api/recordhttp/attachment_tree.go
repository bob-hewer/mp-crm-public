package recordhttp

import (
	"encoding/json"
	"net/http"
	"strconv"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func (h *Handler) attachmentTree(r *http.Request, p iam.Principal, route Route, body map[string]any) (Result, error) {
	if p.KeyID != "" {
		return Result{}, records.ErrForbidden
	}
	if r.Method != http.MethodPost || r.URL.RawQuery != "" || r.URL.ForceQuery {
		return Result{}, records.ErrInvalid
	}
	query, err := decodeAttachmentTree(body)
	if err != nil {
		return Result{}, err
	}
	repo, ok := h.Repository.(records.AttachmentTreeRepository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	root := records.Ref{Object: route.Object, ID: route.ID}
	page, err := repo.AttachmentTree(r.Context(), p, root, query)
	if err != nil {
		return Result{}, err
	}
	if page.Items == nil {
		page.Items = []records.AttachmentTreeItem{}
	}
	return Result{http.StatusOK, page}, nil
}

func decodeAttachmentTree(body map[string]any) (records.AttachmentTreeQuery, error) {
	q := records.AttachmentTreeQuery{Limit: records.DefaultPageSize}
	for key, value := range body {
		switch key {
		case "includeTotal":
			flag, ok := value.(bool)
			if !ok {
				return q, records.ErrInvalid
			}
			q.IncludeTotal = flag
		case "path":
			path, ok := value.([]any)
			if !ok || len(path) > records.MaxAttachmentDepth {
				return q, records.ErrInvalid
			}
			for _, item := range path {
				hop, _ := item.(map[string]any)
				if len(hop) != 3 {
					return q, records.ErrInvalid
				}
				field, _ := hop["field"].(string)
				object, _ := hop["object"].(string)
				id, _ := hop["id"].(string)
				q.Path = append(q.Path, records.AttachmentTreeHop{Field: field, Object: object, ID: id})
			}
		case "field":
			q.Field, _ = value.(string)
			if q.Field == "" {
				return q, records.ErrInvalid
			}
		case "limit", "offset":
			number, _ := value.(json.Number)
			n, err := strconv.Atoi(number.String())
			if err != nil {
				return q, records.ErrInvalid
			}
			if key == "limit" {
				q.Limit = n
			} else {
				q.Offset = n
			}
		default:
			return q, records.ErrInvalid
		}
	}
	if !q.Valid() {
		return q, records.ErrInvalid
	}
	return q, nil
}
