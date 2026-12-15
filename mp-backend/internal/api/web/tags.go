package web

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

type tagStore interface {
	TagCatalog(context.Context, iam.Principal) (records.TagCatalog, error)
	SaveTagCatalog(context.Context, iam.Principal, records.TagCatalog) (records.TagCatalog, error)
	CreateTag(context.Context, iam.Principal, records.QuerySource, string, string) (records.TagCatalog, error)
}

type tagCatalogRequest records.TagCatalog

func (c *tagCatalogRequest) UnmarshalJSON(raw []byte) error {
	body, err := jsonutil.ParseObject(raw)
	items, ok := body["items"].([]any)
	if err != nil || len(body) != 2 || body["version"] == nil || !ok {
		return records.ErrInvalid
	}
	// A missing active flag must not silently deactivate a shared option.
	// Empty strings for key and color request the server defaults.
	for _, item := range items {
		fields, ok := item.(map[string]any)
		if !ok || fields["key"] == nil || fields["label"] == nil || fields["color"] == nil || fields["active"] == nil {
			return records.ErrInvalid
		}
		for key, value := range fields {
			switch key {
			case "key", "label", "color", "active":
			case "icon", "description":
				if value == nil {
					return records.ErrInvalid
				}
			case "labels":
				labels, ok := value.(map[string]any)
				if !ok {
					return records.ErrInvalid
				}
				for lang, label := range labels {
					if (lang != "ru" && lang != "en") || label == nil {
						return records.ErrInvalid
					}
				}
			default:
				return records.ErrInvalid
			}
		}
	}
	if err := json.Unmarshal(raw, (*records.TagCatalog)(c)); err != nil || c.Version < 0 || c.Version > records.MaxSafeInteger {
		return records.ErrInvalid
	}
	return nil
}

type createTagRequest struct {
	label  string
	locale string
	source records.QuerySource
}

func (in *createTagRequest) UnmarshalJSON(raw []byte) error {
	body, err := jsonutil.ParseObject(raw)
	if err != nil {
		return records.ErrInvalid
	}
	return in.decode(body)
}

func (in *createTagRequest) decode(body map[string]any) error {
	label, ok := body["label"].(string)
	if !ok || strings.TrimSpace(label) == "" {
		return records.ErrInvalid
	}
	delete(body, "label")
	locale := ""
	if value, present := body["locale"]; present {
		locale, ok = value.(string)
		if !ok || locale != "ru" && locale != "en" {
			return records.ErrInvalid
		}
		delete(body, "locale")
	}
	query, err := recordhttp.DecodeRecordQuery(map[string]any{"source": body})
	if err != nil || query.Source == nil {
		return records.ErrInvalid
	}
	in.label, in.locale, in.source = label, locale, *query.Source
	return nil
}

func (rt *Router) optionSource(ctx context.Context, p iam.Principal, source records.QuerySource) (records.QuerySource, error) {
	if source.DraftRevision > 0 {
		// The draft graph comes only from the current user's trusted draft store.
		if rt.records.Drafts == nil {
			return records.QuerySource{}, records.ErrUnavailable
		}
		view, err := rt.records.Drafts.QueryInput(ctx, p, records.Ref{Object: source.Object, ID: source.ID})
		if err != nil {
			return records.QuerySource{}, err
		}
		if view.Revision != source.DraftRevision || len(view.Conflicts) != 0 {
			return records.QuerySource{}, records.ErrVersionConflict
		}
		source.Draft = &view
	}
	return source, nil
}

func (rt *Router) createTag(ctx context.Context, p iam.Principal, store tagStore, input createTagRequest) (records.TagCatalog, error) {
	source, err := rt.optionSource(ctx, p, input.source)
	if err != nil {
		return records.TagCatalog{}, err
	}
	return store.CreateTag(ctx, p, source, input.label, input.locale)
}

func (rt *Router) browserTags(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	if rt.records == nil {
		reject(w, 503, "records_unavailable")
		return
	}
	store, ok := rt.records.Repository.(tagStore)
	if !ok || r.Method == "PUT" && rt.isAdministrator == nil {
		reject(w, 503, "records_unavailable")
		return
	}
	if r.URL.RawQuery != "" || len(r.Header.Values("Idempotency-Key")) != 0 || r.Method == "GET" && r.ContentLength != 0 {
		reject(w, 400, "invalid_tags")
		return
	}
	ctx := r.Context()
	var result records.TagCatalog
	var err error
	switch r.Method {
	case "GET":
		result, err = store.TagCatalog(ctx, p)
	case "PUT":
		var admin bool
		admin, err = rt.isAdministrator(ctx, p)
		if err != nil {
			break
		}
		if !admin {
			err = records.ErrForbidden
			break
		}
		var input tagCatalogRequest
		if !decodeLimitedBody(w, r, &input, "invalid_tags", records.MaxTagCatalogBytes) {
			return
		}
		result, err = store.SaveTagCatalog(ctx, p, records.TagCatalog(input))
	case "POST":
		var input createTagRequest
		if !decodeBody(w, r, &input, "invalid_tags") {
			return
		}
		result, err = rt.createTag(ctx, p, store, input)
	}
	switch {
	case err == nil:
		if result.Items == nil {
			result.Items = []records.TagOption{}
		}
		reply(w, 200, result)
	case errors.Is(err, iam.ErrInvalidCredential):
		iamError(w, err)
	case errors.Is(err, access.ErrForbidden):
		reject(w, 403, "record_forbidden")
	default:
		problem := recordhttp.Failure(err)
		reject(w, problem.Status, strings.ToLower(problem.Code))
	}
}
