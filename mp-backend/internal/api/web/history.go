package web

import (
	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"net/http"
	"strings"
)

type LiveRepository = records.LiveRepository

func (rt *Router) historyRoute(path string) (string, http.HandlerFunc, bool) {
	if path == "/admin/audit" {
		return "GET", rt.sessionAction(rt.audit), true
	}
	if !strings.HasPrefix(path, "/records/") || !strings.HasSuffix(path, "/history") {
		return "", nil, false
	}
	parts := strings.Split(path, "/")
	if len(parts) != 5 || !metadata.ValidObjectKey(parts[2]) || !records.ValidID(parts[3]) {
		return "", nil, false
	}
	ref := records.Ref{Object: parts[2], ID: parts[3]}
	return "GET", rt.sessionAction(func(w http.ResponseWriter, r *http.Request, p iam.Principal) {
		if rt.live == nil {
			reject(w, 503, "records_unavailable")
			return
		}
		q, err := jobQuery(r, "limit", "before", "field", "action", "actorId")
		limit, e1 := jobNumber(q, "limit", 50, 1, 100)
		before, e2 := jobNumber(q, "before", 0, 1, records.MaxSafeInteger)
		filter := records.HistoryQuery{Limit: int(limit), Before: before, Field: q.Get("field"), Action: q.Get("action"), ActorID: q.Get("actorId")}
		if err != nil || e1 != nil || e2 != nil || filter.Validate() != nil {
			reject(w, 400, "invalid_record")
			return
		}
		page, err := rt.live.repo.History(r.Context(), p, ref, filter)
		if err != nil {
			problem := recordhttp.Failure(err)
			reject(w, problem.Status, strings.ToLower(problem.Code))
			return
		}
		reply(w, 200, page)
	}), true
}

func (rt *Router) audit(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	if rt.live == nil {
		reject(w, 503, "records_unavailable")
		return
	}
	q, err := jobQuery(r, "limit", "before", "object", "recordId", "action", "actorId")
	limit, e1 := jobNumber(q, "limit", 50, 1, 100)
	before, e2 := jobNumber(q, "before", 0, 1, records.MaxSafeInteger)
	ref := records.Ref{Object: q.Get("object"), ID: q.Get("recordId")}
	filter := records.HistoryQuery{Limit: int(limit), Before: before, Action: q.Get("action"), ActorID: q.Get("actorId")}
	if err != nil || e1 != nil || e2 != nil || records.ValidateAudit(ref, filter) != nil {
		reject(w, 400, "invalid_record")
		return
	}
	page, err := rt.live.repo.Audit(r.Context(), p, ref, filter)
	if err != nil {
		problem := recordhttp.Failure(err)
		reject(w, problem.Status, strings.ToLower(problem.Code))
		return
	}
	reply(w, 200, page)
}
