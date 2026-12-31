package web

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"mime"
	"net"
	"net/http"
	"time"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/iam"
)

func (rt *Router) bulkJobs(w http.ResponseWriter, r *http.Request, p iam.Principal, id string, result bool) {
	if rt.jobs.Repository == nil {
		reject(w, 503, "jobs_unavailable")
		return
	}
	ctx := r.Context()
	var fields []string
	if result {
		fields = []string{"after"}
	}
	streamed := false
	if r.Method == http.MethodPost {
		media, _, err := mime.ParseMediaType(single(r.Header, "Content-Type"))
		streamed = media == "application/x-ndjson" && id == "imports"
		if err != nil || (!streamed && media != "application/json") {
			reject(w, 415, "unsupported_media_type")
			return
		}
		if streamed {
			fields = []string{"object", "batchSize"}
		}
	}

	q, err := jobQuery(r, fields...)
	if err != nil {
		jobError(w, err)
		return
	}
	keys := r.Header.Values("Idempotency-Key")
	if len(keys) > 0 && (r.Method != "POST" || len(keys) != 1 || !records.ValidReplayKey(keys[0])) {
		jobError(w, jobs.ErrInvalid)
		return
	}
	if r.Method == "POST" {
		if rt.jobs.Bulk == nil {
			reject(w, 503, "jobs_unavailable")
			return
		}
		if streamed {
			object := q.Get("object")
			batch, err := jobNumber(q, "batchSize", records.DefaultPageSize, 1, records.MaxRequestRecords)
			if !metadata.ValidObjectKey(object) || err != nil {
				jobError(w, jobs.ErrInvalid)
				return
			}
			var key string
			if len(keys) == 1 {
				key = keys[0]
			}
			rt.streamImport(w, r, p, object, batch, key)
			return
		}
		kind := bulk.ImportKind
		if id == "exports" {
			kind = bulk.ExportKind
		}
		var raw json.RawMessage
		if !decodeLimitedBody(w, r, &raw, "invalid_job", bulk.MaxBytes) {
			return
		}
		// The concrete consumer validates its input and current record permissions.
		// Group, consumer and owner never come from request data.
		if err := rt.jobs.Bulk.Authorize(ctx, p, kind, raw); err != nil {
			jobError(w, err)
			return
		}
		req := jobs.Request{Group: bulk.Group, Kind: kind, SubjectID: p.SubjectID, Payload: raw}
		if len(keys) == 1 {
			req.DedupKey = keys[0]
		}
		j, err := rt.jobs.Repository.Enqueue(ctx, req)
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
	if r.Method == http.MethodDelete {
		j, err := rt.jobs.Repository.CancelOwnedJob(ctx, id, p.SubjectID)
		if err != nil {
			jobError(w, err)
			return
		}
		reply(w, 200, rt.summarizeOwnedJob(r.Context(), p, j))
		return
	}
	j, err := rt.jobs.Repository.GetOwnedJob(ctx, id, p.SubjectID)
	if err != nil {
		jobError(w, err)
		return
	}
	if !result && j.SubjectID == p.SubjectID && j.Group == bulk.Group && j.Kind == publication.SchemaPlanKind {
		reply(w, 200, rt.summarizeOwnedJob(r.Context(), p, j))
		return
	}
	if !ownedBulkJob(j, p.SubjectID) {
		jobError(w, jobs.ErrNotFound)
		return
	}
	if !result {
		reply(w, 200, rt.summarizeOwnedJob(r.Context(), p, j))
		return
	}
	if rt.jobs.Bulk == nil {
		reject(w, 503, "jobs_unavailable")
		return
	}
	after, err := jobCursor(q, "after", 0, math.MaxInt64)
	if err != nil {
		jobError(w, err)
		return
	}
	page := struct {
		Number *int64        `json:"number"`
		Rows   []records.Row `json:"rows"`
	}{Rows: []records.Row{}}
	if j.State != "succeeded" {
		jobError(w, jobs.ErrConflict)
		return
	}
	if j.Kind == bulk.ImportKind {
		reply(w, 200, page)
		return
	}
	pages, err := rt.jobs.Repository.JobResult(ctx, id, p.SubjectID, after, 1)
	if err != nil {
		jobError(w, err)
		return
	}
	if len(pages) > 0 {
		rows, err := rt.jobs.Bulk.Result(ctx, p, pages[0].Data)
		if err != nil {
			jobError(w, err)
			return
		}
		page.Number = &pages[0].Number
		page.Rows = jobList(rows)
	}
	reply(w, 200, page)
}

func ownedBulkJob(j jobs.Job, subject string) bool {
	return j.SubjectID == subject && j.Group == bulk.Group && (j.Kind == bulk.ImportKind || j.Kind == bulk.ExportKind)
}

type ownedJobSummary struct {
	jobSummary
	RowFailure *jobs.RowFailure `json:"rowFailure,omitempty"`
}

func (rt *Router) summarizeOwnedJob(ctx context.Context, p iam.Principal, j jobs.Job) ownedJobSummary {
	summary := ownedJobSummary{jobSummary: summarizeJob(j)}
	if j.State == "failed" && j.Kind == bulk.ImportKind && j.RowFailure != nil && ownedBulkJob(j, p.SubjectID) {
		row := *j.RowFailure
		row.Issues = nil
		if rt.jobs.Bulk != nil {
			row.Issues = rt.jobs.Bulk.VisibleImportIssues(ctx, p, j.RowFailure.Issues)
		}
		summary.RowFailure = &row
		if summary.Diagnostic != nil {
			if event := (recordhttp.Problem{Code: summary.LastError, Issues: row.Issues}).Diagnostic(j.ID, j.Kind); event != nil {
				summary.Diagnostic = event
			}
			position := row.SourceRow
			if position == 0 {
				position = row.Row
			}
			for i := range summary.Diagnostic.Reasons {
				summary.Diagnostic.Reasons[i].Row = int(position)
			}
			summary.Diagnostic.Truncated = row.Additional > 0
			summary.Diagnostic.Additional = row.Additional
		}
	}
	return summary
}

// A scheduled export has no submission response. Its owner can find the run
// using the schedule UUID, including after the schedule is deleted.
func (rt *Router) listOwnedBulkJobs(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	if rt.jobs.Repository == nil {
		reject(w, 503, "jobs_unavailable")
		return
	}
	if r.ContentLength != 0 || len(r.Header.Values("Idempotency-Key")) > 0 {
		jobError(w, jobs.ErrInvalid)
		return
	}
	q, err := jobQuery(r, "scheduleId", "limit", "offset")
	if err != nil {
		jobError(w, err)
		return
	}
	scheduleID := q.Get("scheduleId")
	if scheduleID != "" && !identity.Valid(scheduleID) {
		jobError(w, jobs.ErrInvalid)
		return
	}
	limit, offset, err := jobPagination(q)
	if err != nil {
		jobError(w, err)
		return
	}
	runs, err := rt.jobs.Repository.ListOwnedBulkJobs(r.Context(), p.SubjectID, scheduleID, limit, offset)
	if err != nil {
		jobError(w, err)
		return
	}
	out := make([]ownedJobSummary, 0, len(runs))
	for _, j := range runs {
		if !ownedBulkJob(j, p.SubjectID) || (scheduleID != "" && j.ScheduleID != scheduleID) {
			reject(w, 503, "jobs_unavailable")
			return
		}
		out = append(out, rt.summarizeOwnedJob(r.Context(), p, j))
	}
	reply(w, 200, out)
}

func (rt *Router) jobAccepted(w http.ResponseWriter, r *http.Request, p iam.Principal, j jobs.Job) {
	w.Header().Set("Location", "/api/web/jobs/"+j.ID)
	if w.Header().Get("Access-Control-Allow-Origin") != "" {
		w.Header().Add("Access-Control-Expose-Headers", "Location")
	}
	reply(w, http.StatusAccepted, rt.summarizeOwnedJob(r.Context(), p, j))
}

// The streaming consumer authorizes the object before reading the bounded body.
// A separate response deadline leaves time to report an expired upload.
func (rt *Router) streamImport(w http.ResponseWriter, r *http.Request, p iam.Principal, object string, batch int, key string) {
	if r.ContentLength > bulk.MaxStreamBytes {
		reject(w, 413, "request_too_large")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	deadline, _ := ctx.Deadline()
	ctl := http.NewResponseController(w)
	_ = ctl.SetReadDeadline(deadline)
	_ = ctl.SetWriteDeadline(deadline.Add(5 * time.Second))
	body := http.MaxBytesReader(w, r.Body, bulk.MaxStreamBytes)
	defer body.Close()
	j, err := rt.jobs.Bulk.SubmitStream(ctx, p, object, batch, key, body)
	if err != nil {
		var maxBytes *http.MaxBytesError
		var network net.Error
		switch {
		case errors.Is(err, bulk.ErrTooLarge) || errors.As(err, &maxBytes):
			reject(w, 413, "request_too_large")
		case errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &network) && network.Timeout()):
			reject(w, 408, "request_timeout")
		default:
			jobError(w, err)
		}
		return
	}
	rt.jobAccepted(w, r, p, j)
}
