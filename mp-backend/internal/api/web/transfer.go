package web

import (
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
)

type transferRepository interface {
	transfer.Repository
	transfer.History
}

// Check both grants before reading a configuration archive or selection.
func (rt *Router) transferServices(w http.ResponseWriter, ctx context.Context, p iam.Principal) (transfer.Publisher, transferRepository, bool) {
	publisher, ok := rt.metadataProvider.(transfer.Publisher)
	if rt.records == nil || !ok || rt.isAdministrator == nil || rt.canAccessResource == nil {
		reject(w, 503, "metadata_unavailable")
		return nil, nil, false
	}
	repo, ok := rt.records.Repository.(transferRepository)
	if !ok {
		reject(w, 503, "metadata_unavailable")
		return nil, nil, false
	}
	admin, err := rt.isAdministrator(ctx, p)
	if err == nil && admin {
		admin, err = rt.canAccessResource(ctx, p, "admin", "metadata", "update")
	}
	if err != nil {
		reject(w, 503, "metadata_unavailable")
		return nil, nil, false
	}
	if !admin {
		reject(w, 403, "metadata_forbidden")
		return nil, nil, false
	}
	return publisher, repo, true
}

func (rt *Router) legacyImport(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	ctx, cancel := importContext(w, r)
	defer cancel()
	publisher, repo, ok := rt.transferServices(w, ctx, p)
	if !ok {
		return
	}
	media, _, err := mime.ParseMediaType(single(r.Header, "Content-Type"))
	if err != nil || media != "application/zip" {
		reject(w, 415, "unsupported_media_type")
		return
	}
	choice, digest, ok := archiveOptions(r.URL.RawQuery, strings.HasSuffix(r.URL.Path, "/apply"))
	if !ok {
		reject(w, 400, "invalid_import")
		return
	}
	kind := "legacy"
	if choice.Restore {
		kind = "restore"
	}
	runTransfer(w, ctx, repo, p, kind, digest != "", func(ctx context.Context) (any, error) {
		if r.ContentLength > transfer.MaxCompressed {
			return nil, &http.MaxBytesError{Limit: transfer.MaxCompressed}
		}
		data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, transfer.MaxCompressed))
		if err != nil {
			var large *http.MaxBytesError
			if errors.As(err, &large) {
				return nil, large
			}
			return nil, records.ErrInvalid
		}
		archive, err := transfer.Decode(data)
		if err != nil {
			return nil, errInvalidArchive
		}
		if !strings.HasSuffix(r.URL.Path, "/sections") {
			return archive.Process(ctx, p, choice, digest, publisher, repo)
		}
		if r.URL.RawQuery != "" {
			return nil, records.ErrInvalid
		}
		inventory, _, err := archive.Select(publisher.Snapshot(), p.SubjectID, choice, "")
		if err != nil {
			return nil, records.ErrUnavailable
		}
		return struct {
			RestoreAvailable bool     `json:"restoreAvailable"`
			Selected         []string `json:"selected"`
			Unsupported      []string `json:"unsupported"`
		}{archive.RestoreAvailable(), inventory.Selected, inventory.Unsupported}, nil
	})
}

var errInvalidArchive = errors.New("invalid ZIP archive")

func restoreConflictCode(err error) string {
	switch {
	case errors.Is(err, transfer.ErrRestoreTaskTrash):
		return "restore_task_trash"
	case errors.Is(err, transfer.ErrRestoreAlreadyApplied):
		return "restore_already_applied"
	case errors.Is(err, transfer.ErrRestoreNotEmpty):
		return "restore_not_empty"
	case errors.Is(err, transfer.ErrRestorePreviewStale), errors.Is(err, metadata.ErrRevisionConflict):
		return "restore_preview_stale"
	case errors.Is(err, records.ErrConflict):
		return "restore_conflict"
	default:
		return ""
	}
}

func transferProblem(kind string, err error) (int, string) {
	if kind == "restore" {
		if code := restoreConflictCode(err); code != "" {
			return http.StatusConflict, code
		}
	}
	var large *http.MaxBytesError
	switch {
	case err == nil:
		return 200, ""
	case errors.As(err, &large):
		return 413, "request_too_large"
	case errors.Is(err, errInvalidArchive):
		return 400, "invalid_archive"
	case errors.Is(err, metadata.ErrRevisionConflict), errors.Is(err, records.ErrConflict):
		return 409, "import_conflict"
	case errors.Is(err, metadata.ErrChangeForbidden), errors.Is(err, records.ErrForbidden):
		return 403, "metadata_forbidden"
	case errors.Is(err, records.ErrNotFound):
		return 400, "missing_import_dependency"
	case errors.Is(err, metadata.ErrInvalidChange), errors.Is(err, records.ErrInvalid):
		return 400, "invalid_import"
	default:
		return 503, "metadata_unavailable"
	}
}

func transferReply(w http.ResponseWriter, kind string, result any, err error) {
	status, code := transferProblem(kind, err)
	if err == nil {
		reply(w, 200, result)
		return
	}
	if code != "invalid_import" {
		reject(w, status, code)
		return
	}
	reply(w, status, struct {
		Error  string               `json:"error"`
		Issues []records.FieldError `json:"issues,omitempty"`
	}{code, records.ValidationIssues(err)})
}

func archiveOptions(query string, apply bool) (transfer.Selection, string, bool) {
	var selection transfer.Selection
	q, err := url.ParseQuery(query)
	if err != nil || len(q["digest"]) > 1 || apply != (len(q["digest"]) == 1) || apply && !validMetadataRevision(q.Get("digest")) {
		return selection, "", false
	}
	for k := range q {
		if k != "restore" && k != "digest" && k != "section" && k != "replace" {
			return selection, "", false
		}
	}
	if flags, ok := q["restore"]; ok {
		if len(flags) != 1 || flags[0] != "true" || q.Has("section") || q.Has("replace") {
			return selection, "", false
		}
		selection.Restore = true
	}
	selection.Keys = q["section"]
	selection.Replacements = map[string]string{}
	for _, pair := range q["replace"] {
		from, to, found := strings.Cut(pair, ":")
		if !found || !records.ValidID(from) || !records.ValidID(to) || selection.Replacements[from] != "" {
			return selection, "", false
		}
		selection.Replacements[from] = to
	}
	return selection, q.Get("digest"), true
}
