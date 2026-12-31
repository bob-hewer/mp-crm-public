package web

import (
	"context"
	"errors"
	"io"
	"log"
	"mime"
	"mime/multipart"
	"net/http"
	"time"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type sheetImporter interface {
	ImportSheet(context.Context, iam.Principal, bulk.SheetInput, string, io.Reader, bulk.SheetPublisher) (bulk.SheetPreview, jobs.Job, error)
}

// Require the options before the file so permission checks run before staging.
// Report a trailing part to the core before it can enqueue a complete input.
type lastSheetPart struct {
	*multipart.Part
	reader *multipart.Reader
}

func (s lastSheetPart) Read(p []byte) (int, error) {
	n, err := s.Part.Read(p)
	if errors.Is(err, io.EOF) {
		if _, next := s.reader.NextPart(); next != io.EOF {
			return n, jobs.ErrInvalid
		}
	}
	return n, err
}

func (rt *Router) importSheet(w http.ResponseWriter, r *http.Request, p iam.Principal, apply bool) {
	importer, ok := rt.jobs.Bulk.(sheetImporter)
	publisher, ready := rt.metadataProvider.(bulk.SheetPublisher)
	if !ok || !ready || rt.jobs.Repository == nil {
		jobError(w, records.ErrUnavailable)
		return
	}
	keys := r.Header.Values("Idempotency-Key")
	if r.URL.RawQuery != "" || apply && (len(keys) != 1 || !records.ValidReplayKey(keys[0])) || !apply && len(keys) != 0 {
		jobError(w, jobs.ErrInvalid)
		return
	}
	media, _, err := mime.ParseMediaType(single(r.Header, "Content-Type"))
	if media != "multipart/form-data" || err != nil {
		reject(w, 415, "unsupported_media_type")
		return
	}
	ctx, cancel := importContext(w, r)
	defer cancel()
	const maxBody = bulk.MaxStreamBytes + 2*bulk.MaxBytes
	if r.ContentLength > maxBody {
		reject(w, 413, "request_too_large")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	defer r.Body.Close()
	form, err := r.MultipartReader()
	if err != nil {
		jobError(w, jobs.ErrInvalid)
		return
	}
	part, err := form.NextPart()
	if err != nil || part.FormName() != "options" || part.FileName() != "" {
		jobError(w, jobs.ErrInvalid)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(part, bulk.MaxBytes+1))
	if err != nil || len(raw) > bulk.MaxBytes {
		jobError(w, jobs.ErrInvalid)
		return
	}
	q, err := bulk.ParseSheetInput(raw)
	if err != nil || apply != (q.Digest != "") {
		jobError(w, jobs.ErrInvalid)
		return
	}
	if q.AddsFields() {
		if rt.canAccessResource == nil {
			jobError(w, records.ErrUnavailable)
			return
		}
		allowed, err := rt.canAccessResource(ctx, p, "admin", "metadata", "update")
		if err != nil {
			jobError(w, err)
			return
		}
		if !allowed {
			jobError(w, records.ErrForbidden)
			return
		}
	}
	file, err := form.NextPart()
	if err != nil || file.FormName() != "file" {
		jobError(w, jobs.ErrInvalid)
		return
	}
	report, j, err := importer.ImportSheet(ctx, p, q, r.Header.Get("Idempotency-Key"), lastSheetPart{file, form}, publisher)
	if err != nil {
		var large *http.MaxBytesError
		switch {
		case errors.Is(err, metadata.ErrInvalidChange), errors.Is(err, metadata.ErrRevisionConflict), errors.Is(err, metadata.ErrChangeForbidden):
			metadataError(w, err, nil)
		case errors.Is(err, bulk.ErrTooLarge), errors.As(err, &large):
			reject(w, 413, "request_too_large")
		case errors.Is(ctx.Err(), context.DeadlineExceeded), errors.Is(err, context.DeadlineExceeded):
			reject(w, 408, "request_timeout")
		case errors.Is(err, io.ErrUnexpectedEOF):
			jobError(w, jobs.ErrInvalid)
		default:
			jobError(w, err)
		}
		return
	}
	if apply {
		rt.jobAccepted(w, r, p, j)
		return
	}
	if event := report.Diagnostic; event != nil {
		w.Header().Set(recordhttp.EventHeader, event.EventID)
		recordhttp.LogDiagnostic(log.Default(), "sheet preview: request=%s reasons=%d", event.EventID, len(event.Reasons)+event.Additional)
	}
	reply(w, 200, report)
}

func importContext(w http.ResponseWriter, r *http.Request) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	deadline, _ := ctx.Deadline()
	ctl := http.NewResponseController(w)
	_ = ctl.SetReadDeadline(deadline)
	_ = ctl.SetWriteDeadline(deadline.Add(5 * time.Second))
	return ctx, cancel
}
