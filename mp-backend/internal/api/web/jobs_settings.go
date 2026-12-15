package web

import (
	"bytes"
	"encoding/json"
	"net/http"
	"slices"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/iam"
)

type scheduledJobInput struct {
	Group    string          `json:"group"`
	Kind     string          `json:"kind"`
	Cron     string          `json:"cron"`
	Timezone string          `json:"timezone"`
	Enabled  bool            `json:"enabled"`
	Payload  json.RawMessage `json:"payload"`
}

func (rt *Router) jobSettings(w http.ResponseWriter, r *http.Request, p iam.Principal, parts []string) {
	if rt.canAccessResource == nil || rt.jobs.Repository == nil {
		reject(w, 503, "jobs_unavailable")
		return
	}
	ctx := r.Context()
	action := settingsAction(r.Method)
	allowed, err := rt.canAccessResource(ctx, p, "admin", "jobs", action)
	if err != nil {
		jobError(w, err)
		return
	}
	if !allowed {
		reject(w, 403, "jobs_forbidden")
		return
	}
	// Only manual bulk submissions support replay keys. Ignoring one here could
	// create additional queues or schedules when a client repeats a request.
	if len(r.Header.Values("Idempotency-Key")) > 0 {
		jobError(w, jobs.ErrInvalid)
		return
	}
	if (r.Method == http.MethodGet || r.Method == http.MethodDelete) && r.ContentLength != 0 {
		jobError(w, jobs.ErrInvalid)
		return
	}
	var fields []string
	if parts[0] == "runs" {
		fields = []string{"group", "state", "limit", "offset"}
	}
	q, err := jobQuery(r, fields...)
	if err != nil {
		jobError(w, err)
		return
	}
	var change jobs.GroupSettings
	var scheduled jobs.Schedule
	var source jobs.Schedule
	var filter jobs.Filter
	switch {
	case parts[0] == "groups" && r.Method == "PUT", parts[0] == "schedules" && r.Method == "PATCH":
		var body struct {
			Cron     string `json:"cron"`
			Timezone string `json:"timezone"`
			Enabled  bool   `json:"enabled"`
		}
		if !jobObject(w, r, &body, 16<<10, []string{"cron", "enabled"}, []string{"cron", "timezone", "enabled"}) {
			return
		}
		if parts[0] == "groups" {
			change = jobs.GroupSettings{ID: parts[1], Cron: body.Cron, Timezone: body.Timezone, Enabled: body.Enabled}
			break
		}
		// The registered consumer validator may open a record transaction.
		// Release the settings connection first, then compare the definition
		// under the write lock so a concurrent replacement cannot be lost.
		err = rt.jobs.Repository.WithSettingsAccess(ctx, p, action, func(a jobs.Administration) error {
			var e error
			source, e = a.LockOwnedExportSchedule(ctx, parts[1])
			return e
		})
		if err != nil {
			jobError(w, err)
			return
		}
		scheduled = source
		scheduled.Cron, scheduled.Enabled = body.Cron, body.Enabled
		if body.Timezone != "" {
			scheduled.Timezone = body.Timezone
		}
	case parts[0] == "schedules" && (r.Method == "POST" || r.Method == "PUT"):
		var body scheduledJobInput
		if !jobObject(w, r, &body, 1<<20, []string{"group", "kind", "cron", "enabled", "payload"}, []string{"group", "kind", "cron", "timezone", "enabled", "payload"}) {
			return
		}
		scheduled = jobs.Schedule{Group: body.Group, Kind: body.Kind, SubjectID: p.SubjectID, Cron: body.Cron, Timezone: body.Timezone, Enabled: body.Enabled, Payload: body.Payload}
		if r.Method == "PUT" {
			scheduled.ID = parts[1]
		}
	case parts[0] == "runs":
		limit, offset, err := jobPagination(q)
		if err != nil {
			jobError(w, err)
			return
		}
		state := q.Get("state")
		if !slices.Contains([]string{"", "queued", "running", "succeeded", "failed", "canceled"}, state) {
			jobError(w, jobs.ErrInvalid)
			return
		}
		filter = jobs.Filter{Group: q.Get("group"), State: state, Limit: limit, Offset: offset}
	case parts[0] == "groups" && r.Method == http.MethodPost:
		if r.ContentLength != 0 {
			jobError(w, jobs.ErrInvalid)
			return
		}
	}
	if parts[0] == "schedules" && r.Method != "GET" && r.Method != "DELETE" {
		if rt.jobs.ValidateSchedule == nil {
			reject(w, 503, "jobs_unavailable")
			return
		}
		if err = rt.jobs.ValidateSchedule(ctx, p.SubjectID, scheduled.Group, scheduled.Kind, scheduled.Payload); err != nil {
			jobError(w, err)
			return
		}
	}
	// Changes and reads share the same transaction as the final access check.
	// Do not write a success response until that transaction has committed.
	code := 200
	var response any
	err = rt.jobs.Repository.WithSettingsAccess(ctx, p, action, func(a jobs.Administration) error {
		switch parts[0] {
		case "groups":
			switch r.Method {
			case "GET":
				v, e := a.Groups(ctx)
				response = jobList(v)
				return e
			case "PUT":
				code = 204
				return a.SetGroup(ctx, change)
			default:
				v, e := a.AddQueue(ctx, parts[1])
				response = v
				code = 201
				return e
			}
		case "queues":
			v, e := a.Queues(ctx)
			response = jobList(v)
			return e
		case "statistics":
			v, e := a.Statistics(ctx)
			response = jobList(v)
			return e
		case "runs":
			v, e := a.ListJobs(ctx, filter)
			if e != nil {
				return e
			}
			out := make([]jobSummary, 0, len(v))
			for _, j := range v {
				out = append(out, summarizeJob(j))
			}
			response = out
			return nil
		case "schedules":
			switch r.Method {
			case "GET":
				v, e := a.Schedules(ctx)
				if e != nil {
					return e
				}
				out := make([]scheduleSummary, 0, len(v))
				for _, s := range v {
					out = append(out, summarizeSchedule(s))
				}
				response = out
				return nil
			case "DELETE":
				code = 204
				return a.DeleteSchedule(ctx, parts[1])
			default:
				if r.Method == "PATCH" {
					current, e := a.LockOwnedExportSchedule(ctx, parts[1])
					if e != nil {
						return e
					}
					if current.Cron != source.Cron || current.Timezone != source.Timezone || current.Enabled != source.Enabled || !bytes.Equal(current.Payload, source.Payload) {
						return jobs.ErrConflict
					}
				}
				v, e := a.SaveSchedule(ctx, scheduled)
				response = summarizeSchedule(v)
				if r.Method == "POST" {
					code = 201
				}
				return e
			}
		}
		return jobs.ErrNotFound
	})
	if err != nil {
		jobError(w, err)
		return
	}
	if code == 204 {
		w.WriteHeader(code)
		return
	}
	reply(w, code, response)
}
