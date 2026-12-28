package web

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/diagnostics"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

// The repository rechecks the settings grant in the same transaction as the
// operation. A session's subject is also the ownership boundary for bulk jobs.
type JobRepository interface {
	WithSettingsAccess(context.Context, access.Principal, string, func(jobs.Administration) error) error
	Enqueue(context.Context, jobs.Request) (jobs.Job, error)
	GetOwnedJob(context.Context, string, string) (jobs.Job, error)
	CancelOwnedJob(context.Context, string, string) (jobs.Job, error)
	ListOwnedBulkJobs(context.Context, string, string, int, int) ([]jobs.Job, error)
	JobResult(context.Context, string, string, int64, int) ([]jobs.ResultPage, error)
}
type BulkJobs interface {
	VisibleImportIssues(context.Context, access.Principal, []records.FieldError) []records.FieldError
	SubmitStream(context.Context, access.Principal, string, int, string, io.Reader) (jobs.Job, error)
	Authorize(context.Context, access.Principal, string, json.RawMessage) error
	Result(context.Context, access.Principal, json.RawMessage) ([]records.Row, error)
}
type JobServices struct {
	Repository       JobRepository
	Bulk             BulkJobs
	ValidateSchedule func(context.Context, string, string, string, json.RawMessage) error
}

func (rt *Router) jobRoute(path string) (string, http.HandlerFunc, bool) {
	if rest, ok := strings.CutPrefix(path, "/admin/jobs/"); ok {
		parts := strings.Split(rest, "/")
		method := ""
		switch {
		case len(parts) == 1:
			switch rest {
			case "groups", "queues", "statistics", "runs":
				method = "GET"
			case "schedules":
				method = "GET, POST"
			}
		case len(parts) == 2 && parts[0] == "groups" && parts[1] != "":
			method = "PUT"
		case len(parts) == 3 && parts[0] == "groups" && parts[1] != "" && parts[2] == "queues":
			method = "POST"
		case len(parts) == 2 && parts[0] == "schedules" && identity.Valid(parts[1]):
			method = "PUT, PATCH, DELETE"
		}
		if method != "" {
			return method, rt.sessionAction(func(w http.ResponseWriter, r *http.Request, p iam.Principal) { rt.jobSettings(w, r, p, parts) }), true
		}
	}
	if path == "/jobs" {
		return "GET", rt.sessionAction(rt.listOwnedBulkJobs), true
	}
	rest, ok := strings.CutPrefix(path, "/jobs/")
	if !ok {
		return "", nil, false
	}
	first, last, child := strings.Cut(rest, "/")
	if last == "file" && (first == "exports" || identity.Valid(first)) {
		method := "GET"
		if first == "exports" {
			method = "POST"
		}
		return method, rt.sessionAction(func(w http.ResponseWriter, r *http.Request, p iam.Principal) { rt.exportSheet(w, r, p, first) }), true
	}
	if first == "imports" && (last == "preview" || last == "apply") {
		return "POST", rt.sessionAction(func(w http.ResponseWriter, r *http.Request, p iam.Principal) {
			rt.importSheet(w, r, p, last == "apply")
		}), true
	}
	method := ""
	switch {
	case !child && (first == "imports" || first == "exports"):
		method = "POST"
	case identity.Valid(first) && !child:
		method = "GET, DELETE"
	case identity.Valid(first) && last == "result":
		method = "GET"
	default:
		return "", nil, false
	}
	return method, rt.sessionAction(func(w http.ResponseWriter, r *http.Request, p iam.Principal) { rt.bulkJobs(w, r, p, first, child) }), true
}

type jobSummary struct {
	Diagnostic    *diagnostics.Event `json:"diagnostic,omitempty"`
	ID            string             `json:"id"`
	Group         string             `json:"group"`
	Kind          string             `json:"kind"`
	ScheduleID    string             `json:"scheduleId,omitempty"`
	QueueID       string             `json:"queueId,omitempty"`
	State         string             `json:"state"`
	Attempts      int                `json:"attempts"`
	Processed     int64              `json:"processed"`
	CreatedAt     time.Time          `json:"createdAt"`
	RunAt         *time.Time         `json:"runAt,omitempty"`
	CanCancel     bool               `json:"canCancel,omitempty"`
	LastError     string             `json:"lastError,omitempty"`
	LastFailureAt *time.Time         `json:"lastFailureAt,omitempty"`
}

func summarizeJob(j jobs.Job) jobSummary {
	out := jobSummary{ID: j.ID, Group: j.Group, Kind: j.Kind, ScheduleID: j.ScheduleID, QueueID: j.QueueID, State: j.State, Attempts: j.Attempts, Processed: j.Processed, CreatedAt: j.CreatedAt, RunAt: j.RunAt}
	out.CanCancel = j.CanCancel
	if jobs.ValidFailureCode(j.LastError) {
		out.LastError = j.LastError
		out.Diagnostic = diagnostics.Failure(j.ID, j.Kind, j.LastError, "job", j.ID)
		out.LastFailureAt = j.LastFailureAt
	}
	return out
}

type scheduleSummary struct {
	ID        string     `json:"id"`
	Group     string     `json:"group"`
	Kind      string     `json:"kind"`
	SubjectID string     `json:"subjectId"`
	Cron      string     `json:"cron"`
	Timezone  string     `json:"timezone"`
	Enabled   bool       `json:"enabled"`
	NextRun   *time.Time `json:"nextRun"`
}

func summarizeSchedule(s jobs.Schedule) scheduleSummary {
	return scheduleSummary{s.ID, s.Group, s.Kind, s.SubjectID, s.Cron, s.Timezone, s.Enabled, s.NextRun}
}
func jobError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, access.ErrInvalidCredential):
		iamError(w, err)
	case errors.Is(err, access.ErrForbidden), errors.Is(err, records.ErrForbidden):
		reject(w, 403, "jobs_forbidden")
	case errors.Is(err, jobs.ErrInvalid), errors.Is(err, records.ErrInvalid):
		reject(w, 400, "invalid_job")
	case errors.Is(err, jobs.ErrNotFound), errors.Is(err, records.ErrNotFound):
		reject(w, 404, "job_not_found")
	case errors.Is(err, jobs.ErrConflict), errors.Is(err, records.ErrConflict):
		reject(w, 409, "job_conflict")
	default:
		reject(w, 503, "jobs_unavailable")
	}
}

// Reject unknown, duplicate, incorrectly cased or explicitly null fields.
// This also prevents clients from assigning an owner, queue, token or state.
func jobObject(w http.ResponseWriter, r *http.Request, dst any, limit int64, required, allowed []string) bool {
	var raw json.RawMessage
	if !decodeLimitedBody(w, r, &raw, "invalid_job", limit) {
		return false
	}
	obj, err := jsonutil.ParseObject(raw)
	if err != nil {
		jobError(w, jobs.ErrInvalid)
		return false
	}
	for key, v := range obj {
		if v == nil || !slices.Contains(allowed, key) {
			jobError(w, jobs.ErrInvalid)
			return false
		}
	}
	for _, key := range required {
		if _, ok := obj[key]; !ok {
			jobError(w, jobs.ErrInvalid)
			return false
		}
	}
	if json.Unmarshal(raw, dst) != nil {
		jobError(w, jobs.ErrInvalid)
		return false
	}
	return true
}
func jobQuery(r *http.Request, allowed ...string) (url.Values, error) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, jobs.ErrInvalid
	}
	for k, vs := range q {
		if len(vs) != 1 || vs[0] == "" || !slices.Contains(allowed, k) {
			return nil, jobs.ErrInvalid
		}
	}
	return q, nil
}
func jobNumber(q url.Values, key string, def, min, max int) (int, error) {
	if !q.Has(key) {
		return def, nil
	}
	n, err := strconv.Atoi(q.Get(key))
	if err != nil || n < min || n > max {
		return 0, jobs.ErrInvalid
	}
	return n, nil
}

func jobCursor(q url.Values, key string, min, max int64) (int64, error) {
	if !q.Has(key) {
		return 0, nil
	}
	n, err := strconv.ParseInt(q.Get(key), 10, 64)
	if err != nil || n < min || n > max {
		return 0, jobs.ErrInvalid
	}
	return n, nil
}

func jobList[T any](items []T) []T {
	if items == nil {
		return []T{}
	}
	return items
}

func jobPagination(q url.Values) (limit, offset int, err error) {
	l, err := jobNumber(q, "limit", 50, 1, 100)
	if err != nil {
		return 0, 0, err
	}
	o, err := jobNumber(q, "offset", 0, 0, 1_000_000)
	return l, o, err
}
