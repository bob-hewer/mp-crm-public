package web

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"strconv"
	"time"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type sheetExporter interface {
	SubmitSheetExport(context.Context, iam.Principal, json.RawMessage, string) (jobs.Job, error)
	WriteSheetExport(context.Context, iam.Principal, string, io.Writer) (string, error)
}

func (rt *Router) exportSheet(w http.ResponseWriter, r *http.Request, p iam.Principal, id string) {
	exporter, ok := rt.jobs.Bulk.(sheetExporter)
	if !ok || rt.jobs.Repository == nil {
		jobError(w, records.ErrUnavailable)
		return
	}
	keys := r.Header.Values("Idempotency-Key")
	if r.URL.RawQuery != "" || len(keys) > 0 && (r.Method != "POST" || len(keys) != 1 || !records.ValidReplayKey(keys[0])) {
		jobError(w, jobs.ErrInvalid)
		return
	}
	if r.Method == "POST" {
		media, _, err := mime.ParseMediaType(single(r.Header, "Content-Type"))
		if err != nil || media != "application/json" {
			reject(w, 415, "unsupported_media_type")
			return
		}
		var raw json.RawMessage
		if !decodeLimitedBody(w, r, &raw, "invalid_job", bulk.MaxBytes) {
			return
		}
		j, err := exporter.SubmitSheetExport(r.Context(), p, raw, r.Header.Get("Idempotency-Key"))
		if err != nil {
			jobError(w, err)
			return
		}
		rt.jobAccepted(w, r, p, j)
		return
	}
	if r.ContentLength != 0 {
		jobError(w, jobs.ErrInvalid)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	deadline, _ := ctx.Deadline()
	ctl := http.NewResponseController(w)
	_ = ctl.SetWriteDeadline(deadline.Add(5 * time.Second))
	file, err := os.CreateTemp("", "mpcrm-export-*")
	if err != nil {
		jobError(w, err)
		return
	}
	if err = os.Remove(file.Name()); err != nil {
		defer os.Remove(file.Name())
	}
	defer file.Close()
	format, err := exporter.WriteSheetExport(ctx, p, id, file)
	if err != nil {
		switch {
		case errors.Is(err, bulk.ErrTooLarge):
			reject(w, 413, "export_too_large")
		case errors.Is(ctx.Err(), context.DeadlineExceeded):
			reject(w, 408, "request_timeout")
		default:
			jobError(w, err)
		}
		return
	}
	size, err := file.Seek(0, io.SeekCurrent)
	if err != nil {
		jobError(w, err)
		return
	}
	if _, err = file.Seek(0, io.SeekStart); err != nil {
		jobError(w, err)
		return
	}
	media := "text/csv; charset=utf-8"
	if format == "xlsx" {
		media = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	}
	_ = ctl.SetWriteDeadline(time.Now().Add(2 * time.Minute))
	w.Header().Set("Content-Type", media)
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("Content-Disposition", `attachment; filename="records.`+format+`"`)
	w.Header().Set("Cache-Control", "private, no-store")
	_, _ = io.Copy(w, file)
}
