package recordhttp

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func (h *Handler) serveEditor(w http.ResponseWriter, r *http.Request, p iam.Principal, route Route, q url.Values) (Result, error) {
	if len(r.Header.Values("Idempotency-Key")) != 0 || p.KeyID != "" {
		return Result{}, records.ErrInvalid
	}
	repo, ok := h.Repository.(records.LayoutRepository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	switch r.Method {
	case http.MethodGet:
		var fields []string
		if !emptyBody(r) {
			return Result{}, records.ErrInvalid
		}
		if len(q) > 0 {
			if !route.schema || !onlyQuery(q, "fields") || len(q["fields"]) != 1 {
				return Result{}, records.ErrInvalid
			}
			fields = strings.Split(q.Get("fields"), ",")
			if len(fields) > 1000 {
				return Result{}, records.ErrInvalid
			}
			seen := map[string]bool{}
			for _, key := range fields {
				if !fieldKey.MatchString(key) || seen[key] {
					return Result{}, records.ErrInvalid
				}
				seen[key] = true
			}
		}
		page, err := repo.EditorPage(r.Context(), p, route.Object, route.Field, fields, r.Header.Get("If-None-Match"), route.relatedFields...)
		if err != nil {
			return Result{}, err
		}
		w.Header().Set("ETag", page.ETag)
		w.Header().Add("Access-Control-Expose-Headers", "ETag")
		w.Header().Set("Cache-Control", "private, no-cache")
		if page.Unchanged {
			return Result{Status: http.StatusNotModified}, nil
		}
		if route.schema {
			return Result{200, page.Schema}, nil
		}
		return Result{200, page}, nil
	case http.MethodDelete:
		v, ok := number(q, "version", 0, 1, records.MaxSafeInteger)
		if !ok || v == 0 || !onlyQuery(q, "version") || !emptyBody(r) {
			return Result{}, records.ErrInvalid
		}
		return Result{Status: 204}, repo.DeleteLayout(r.Context(), p, route.Object, route.Field, v)
	case http.MethodPut:
		if len(q) > 0 {
			return Result{}, records.ErrInvalid
		}
		data, err := readCommandObject(w, r)
		if err != nil {
			return Result{}, err
		}
		if len(data) != 4 || data["content"] == nil || data["version"] == nil || data["fields"] == nil || data["revision"] == nil {
			return Result{}, records.ErrInvalid
		}
		var spec records.Layout
		raw, err := json.Marshal(data)
		if err != nil || json.Unmarshal(raw, &spec) != nil || spec.Revision == "" {
			return Result{}, records.ErrInvalid
		}
		saved, err := repo.PutLayout(r.Context(), p, route.Object, route.Field, spec)
		return Result{200, saved}, err
	}
	return Result{}, records.ErrInvalid
}
