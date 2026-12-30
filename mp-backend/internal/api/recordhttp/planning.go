package recordhttp

import (
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func matchPlanning(op string) (Route, bool) {
	switch op {
	case "availability", "calendar", "backlog", "assignments", "reservations/create", "reservations/change", "reservations/release":
		return Route{Methods: "POST", operation: "planning_" + op}, true
	}
	return Route{}, false
}

func (h *Handler) executePlanning(w http.ResponseWriter, r *http.Request, p iam.Principal, op string) (Result, error) {
	if p.KeyID != "" || r.URL.RawQuery != "" {
		return Result{}, records.ErrInvalid
	}
	body, err := readCommandObject(w, r)
	if err != nil {
		return Result{}, err
	}
	keys := r.Header.Values("Idempotency-Key")
	switch op {
	case "reservations/create", "reservations/change", "reservations/release":
		if len(keys) != 1 || !records.ValidReplayKey(keys[0]) {
			return Result{}, records.ErrInvalid
		}
		return h.executeReservation(r, p, op, body, keys[0])
	}
	if len(keys) != 0 {
		return Result{}, records.ErrInvalid
	}
	repo, ok := h.Repository.(planning.Repository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	ctx := r.Context()
	switch op {
	case "availability":
		q, ok := decodeAvailability(body)
		if !ok {
			return Result{}, records.ErrInvalid
		}
		intervals, err := repo.Availability(ctx, p, q)
		return Result{200, intervals}, err
	case "calendar":
		var q planning.Calendar
		ids, _ := body["resourceIds"].([]any)
		delete(body, "resourceIds")
		if !planningInterval(body, &q.Interval) || !planningPage(body, &q.Page) || len(ids) < 1 || len(ids) > planning.MaxAllocations {
			return Result{}, records.ErrInvalid
		}
		for _, v := range ids {
			id, _ := v.(string)
			if !records.ValidID(id) {
				return Result{}, records.ErrInvalid
			}
			q.ResourceIDs = append(q.ResourceIDs, id)
		}
		page, err := repo.ResourceCalendar(ctx, p, q)
		return Result{200, page}, err
	case "backlog":
		var q planning.Backlog
		if !optionalText(body, "sourceObject", &q.SourceObject) || !optionalText(body, "listId", &q.ListID) ||
			q.SourceObject != "" && (!metadata.ValidObjectKey(q.SourceObject) || q.ListID != "") ||
			q.ListID != "" && !records.ValidID(q.ListID) || !planningPage(body, &q.Page) {
			return Result{}, records.ErrInvalid
		}
		page, err := repo.ResourceBacklog(ctx, p, q)
		return Result{200, page}, err
	case "assignments":
		id, _ := body["taskId"].(string)
		if len(body) != 1 || !records.ValidID(id) {
			return Result{}, records.ErrInvalid
		}
		page, err := repo.TaskAssignments(ctx, p, id)
		return Result{200, page}, err
	}
	return Result{}, records.ErrInvalid
}

func (h *Handler) executeReservation(r *http.Request, p iam.Principal, op string, body map[string]any, key string) (Result, error) {
	raw, err := json.Marshal([]any{op, body})
	if err != nil {
		return Result{}, err
	}
	replay := records.ReplayCommand{Key: key, Object: "Booking", Action: "create", ReadRequired: true, Fingerprint: sha256.Sum256(raw)}
	var cmd planning.Reservation
	if op != "reservations/create" {
		replay.Action = "update"
		if !viewText(body, "id", &cmd.ID) || !records.ValidID(cmd.ID) || !planningNumber(body, "version", &cmd.Version) {
			return Result{}, records.ErrInvalid
		}
	}
	if _, ok := body["taskVersion"]; ok && !planningNumber(body, "taskVersion", &cmd.TaskVersion) {
		return Result{}, records.ErrInvalid
	}
	if op == "reservations/release" {
		if len(body) != 0 {
			return Result{}, records.ErrInvalid
		}
		replay.Action = "delete"
	} else if !decodeReservation(body, &cmd) {
		return Result{}, records.ErrInvalid
	}
	return h.executeReplay(r.Context(), p, replay, func(pinned *Handler) (Result, error) {
		tx, ok := pinned.Repository.(planning.Repository)
		if !ok {
			return Result{}, records.ErrUnavailable
		}
		if op == "reservations/release" {
			err := tx.Release(r.Context(), p, planning.Release{ID: cmd.ID, Version: cmd.Version, TaskVersion: cmd.TaskVersion})
			return Result{Status: 204}, err
		}
		row, err := tx.Reserve(r.Context(), p, cmd)
		status := 200
		if op == "reservations/create" {
			status = 201
		}
		return Result{status, row}, err
	})
}

// Consume exact keys after duplicate-safe parsing. The record scalar decoder
// enforces explicit offsets and PostgreSQL precision before time.Parse.
func planningInterval(body map[string]any, period *planning.Interval) bool {
	for key, dst := range map[string]*time.Time{"start": &period.Start, "end": &period.End} {
		value, ok := records.QueryScalar("datetime", body[key])
		delete(body, key)
		if !ok || value == nil {
			return false
		}
		stamp, err := time.Parse(time.RFC3339Nano, value.(string))
		if err != nil {
			return false
		}
		*dst = stamp
	}
	return period.Valid()
}
func planningNumber(body map[string]any, key string, dst *int64) bool {
	v, ok := parseVersion(body[key])
	delete(body, key)
	*dst = v
	return ok
}
func planningPage(body map[string]any, q *planning.Page) bool {
	if _, ok := body["limit"]; ok {
		var limit int64
		if !planningNumber(body, "limit", &limit) || limit > records.MaxRequestRecords {
			return false
		}
		q.Limit = int(limit)
	}
	return optionalText(body, "cursor", &q.Cursor) && len(body) == 0
}
func decodeAvailability(body map[string]any) (planning.Availability, bool) {
	var q planning.Availability
	if _, editing := body["bookingId"]; editing && (!viewText(body, "bookingId", &q.BookingID) || !planningNumber(body, "bookingVersion", &q.BookingVersion)) {
		return q, false
	}
	list, _ := body["requirements"].([]any)
	if !planningInterval(body, &q.Interval) || !planningNumber(body, "durationSeconds", &q.DurationSeconds) || len(body) != 1 || len(list) < 1 || len(list) > planning.MaxAllocations {
		return q, false
	}
	for _, v := range list {
		m, _ := v.(map[string]any)
		var item planning.Requirement
		if !viewText(m, "resourceId", &item.ResourceID) || !planningNumber(m, "quantity", &item.Quantity) || len(m) != 0 {
			return q, false
		}
		q.Requirements = append(q.Requirements, item)
	}
	return q, q.Valid()
}
func decodeReservation(body map[string]any, cmd *planning.Reservation) bool {
	if raw, ok := body["keepAssignee"]; ok {
		if raw != true {
			return false
		}
		cmd.KeepAssignee = true
		delete(body, "keepAssignee")
	}
	list, _ := body["allocations"].([]any)
	if !planningInterval(body, &cmd.Interval) || !viewText(body, "name", &cmd.Name) || !optionalText(body, "taskId", &cmd.TaskID) || !optionalText(body, "performerId", &cmd.PerformerID) || !optionalText(body, "taskStatus", &cmd.TaskStatus) || len(body) != 1 || len(list) < 1 || len(list) > planning.MaxAllocations {
		return false
	}
	for _, v := range list {
		m, _ := v.(map[string]any)
		var item planning.Allocation
		if !viewText(m, "resourceId", &item.ResourceID) || !planningNumber(m, "quantity", &item.Quantity) || !planningNumber(m, "resourceVersion", &item.ResourceVersion) {
			return false
		}
		if raw, exists := m["window"]; exists {
			delete(m, "window")
			window, _ := raw.(map[string]any)
			item.Window = &planning.Interval{}
			if !planningInterval(window, item.Window) || len(window) != 0 {
				return false
			}
		}
		if len(m) != 0 {
			return false
		}
		cmd.Allocations = append(cmd.Allocations, item)
	}
	return cmd.Valid()
}
