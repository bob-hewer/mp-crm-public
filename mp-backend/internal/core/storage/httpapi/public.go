// Package httpapi owns storage-specific contracts mounted by the browser and integration routers.
package httpapi

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/core/storage"
)

type FileTransfers interface {
	UploadLimit() int64
	Upload(context.Context, string, io.Reader) (storage.File, error)
	Download(context.Context, string, string) (storage.File, io.ReadCloser, error)
}

// Public serves uploads and downloads within the authenticated application user's
// current rights. Key scopes independently cap those rights for this credential.
type Public struct {
	Attachments storage.Attachments
	Files       FileTransfers
	Allowed     func(context.Context, access.Principal, string, string) (bool, error)
}

// PublicResponses applies the integration API's standard error and JSON envelopes.
type PublicResponses struct {
	JSON         func(http.ResponseWriter, int, any)
	Error        func(http.ResponseWriter, int, string, string)
	Unauthorized func(http.ResponseWriter)
}

// Match returns the accepted method and an action that requires an authenticated principal.
func (api Public) Match(path string, out PublicResponses) (string, func(http.ResponseWriter, *http.Request, access.Principal), bool) {
	if method, handler, ok := api.MatchAttachment(path, false, out); ok {
		return method, handler, true
	}
	rest, ok := strings.CutPrefix(path, "/storage/")
	if !ok {
		return "", nil, false
	}
	purpose, id, hasID := strings.Cut(rest, "/")
	if !storage.ValidPurpose(purpose) || (hasID && !identity.Valid(id)) {
		return "", nil, false
	}
	method := http.MethodPost
	if hasID {
		method = http.MethodGet
	}
	return method, func(w http.ResponseWriter, r *http.Request, p access.Principal) { api.serve(w, r, p, purpose, id, out) }, true
}

type uploadReceipt struct {
	ID      string `json:"id"`
	Purpose string `json:"purpose"`
	Size    int64  `json:"size"`
	SHA256  string `json:"sha256"`
}

func (api Public) serve(w http.ResponseWriter, r *http.Request, p access.Principal, purpose, id string, out PublicResponses) {
	op := "read"
	if id == "" {
		op = "write"
	}
	if !slices.Contains(p.KeyScopes, storage.KeyScope(purpose, op)) {
		out.Error(w, 403, "FORBIDDEN", "File access is forbidden.")
		return
	}
	if api.Allowed == nil || api.Files == nil {
		out.unavailable(w)
		return
	}
	allowed, err := api.Allowed(r.Context(), p, purpose, op)
	if errors.Is(err, access.ErrInvalidCredential) {
		out.Unauthorized(w)
		return
	}
	if err != nil {
		out.unavailable(w)
		return
	}
	if !allowed {
		out.Error(w, 403, "FORBIDDEN", "File access is forbidden.")
		return
	}

	// Ordinary JSON endpoints retain their short deadlines. File transfers may
	// stage a full body, contact two providers and stream verified bytes back.
	const budget = 20 * time.Minute
	deadline := time.Now().Add(budget)
	ctl := http.NewResponseController(w)
	_ = ctl.SetReadDeadline(deadline)
	_ = ctl.SetWriteDeadline(deadline)
	ctx, cancel := context.WithDeadline(r.Context(), deadline)
	defer cancel()
	if id == "" {
		typ, _, e := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if e != nil || typ != "application/octet-stream" {
			out.Error(w, 415, "UNSUPPORTED_MEDIA_TYPE", "Send an application/octet-stream body.")
			return
		}
		if r.ContentLength > api.Files.UploadLimit() {
			out.fileError(w, storage.ErrTooLarge)
			return
		}
		f, err := api.Files.Upload(ctx, purpose, r.Body)
		if err != nil {
			out.fileError(w, err)
			return
		}
		w.Header().Set("Location", fmt.Sprintf("/api/v1/storage/%s/%s", purpose, f.ID))
		out.JSON(w, 201, uploadReceipt{f.ID, purpose, f.Size, f.SHA256})
		return
	}
	// Managed content has a narrower owner or field ACL. It can only be
	// downloaded through the attachment route, even with general file rights.
	if purpose == storage.Files && api.Attachments.Claims != nil {
		managed, err := api.Attachments.Claims.ManagedUpload(ctx, id)
		if err != nil {
			out.unavailable(w)
			return
		}
		if managed {
			out.fileError(w, storage.ErrNotFound)
			return
		}
	}
	file, src, err := api.Files.Download(ctx, purpose, id)
	if err != nil {
		out.fileError(w, err)
		return
	}
	defer src.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", `attachment; filename="`+id+`"`)
	w.Header().Set("Content-Length", strconv.FormatInt(file.Size, 10))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, src)
}

func (out PublicResponses) unavailable(w http.ResponseWriter) {
	out.Error(w, 503, "STORAGE_UNAVAILABLE", "File storage is unavailable.")
}

func (out PublicResponses) fileError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, storage.ErrTooLarge):
		out.Error(w, 413, "FILE_TOO_LARGE", "File exceeds the upload limit.")
	case errors.Is(err, storage.ErrNotFound):
		out.Error(w, 404, "NOT_FOUND", "File was not found.")
	case errors.Is(err, storage.ErrInvalid):
		out.Error(w, 400, "INVALID_FILE", "Invalid file request.")
	default:
		out.unavailable(w)
	}
}
