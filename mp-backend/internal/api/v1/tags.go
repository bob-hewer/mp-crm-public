package v1

import (
	"context"
	"net/http"
	"slices"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type tagReader interface {
	TagCatalog(context.Context, iam.Principal) (records.TagCatalog, error)
}

// Integrations address tags by name. Keep the editor's version and internal
// identifiers out of the public representation, even if the store grows.
type publicTag struct {
	Label       string            `json:"label"`
	Color       string            `json:"color"`
	Active      bool              `json:"active"`
	Labels      map[string]string `json:"labels,omitempty"`
	Icon        string            `json:"icon,omitempty"`
	Description string            `json:"description,omitempty"`
}

func serveTags(repo *recordhttp.Handler) func(http.ResponseWriter, *http.Request, iam.Principal) {
	return func(w http.ResponseWriter, r *http.Request, p iam.Principal) {
		if !slices.Contains(p.KeyScopes, iam.RecordReadScope) {
			writeRecordError(w, "tags", records.ErrForbidden)
			return
		}
		if r.URL.RawQuery != "" || r.ContentLength != 0 || len(r.TransferEncoding) > 0 || len(r.Header.Values("Idempotency-Key")) > 0 {
			writeRecordError(w, "tags", records.ErrInvalid)
			return
		}
		var source tagReader
		if repo != nil {
			source, _ = repo.Repository.(tagReader)
		}
		if source == nil {
			writeRecordError(w, "tags", records.ErrUnavailable)
			return
		}
		catalog, err := source.TagCatalog(r.Context(), p)
		if err != nil {
			writeRecordError(w, "tags", err)
			return
		}
		items := make([]publicTag, len(catalog.Items))
		for i, tag := range catalog.Items {
			items[i] = publicTag{
				Label: tag.Label, Color: tag.Color, Active: tag.Active,
				Labels: tag.Labels, Icon: tag.Icon, Description: tag.Description,
			}
		}
		writeJSON(w, http.StatusOK, struct {
			Items []publicTag `json:"items"`
		}{items})
	}
}
