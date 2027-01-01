package recordhttp

import (
	"crypto/sha256"
	"encoding/json"
	"math"
	"net/http"

	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	"mpcrm/internal/iam"
)

func matchTasks(op string) (Route, bool) {
	switch op {
	case "query", "preview", "apply", "seen", "context", "contexts":
		return Route{Object: "Task", Methods: "POST", operation: "task_" + op}, true
	}
	return Route{}, false
}

func decodeTaskQuery(body map[string]any) (tasks.Query, error) {
	var q tasks.Query
	if !viewText(body, "scope", &q.Scope) || !optionalText(body, "object", &q.Object) || !optionalText(body, "id", &q.ID) ||
		!optionalText(body, "groupBy", &q.GroupBy) || !optionalText(body, "column", &q.Column) ||
		!optionalText(body, "boardId", &q.BoardID) || !optionalText(body, "timeZone", &q.TimeZone) ||
		!optionalText(body, "weekStart", &q.WeekStart) || !optionalText(body, "from", &q.From) || !optionalText(body, "to", &q.To) {
		return q, records.ErrInvalid
	}
	criteria := make(map[string]any)
	for _, key := range []string{"filter", "search", "sort"} {
		if value, ok := body[key]; ok {
			criteria[key] = value
			delete(body, key)
		}
	}
	selection, err := decodeQuery(criteria, false)
	if err != nil {
		return q, err
	}
	q.Filter, q.Search = selection.Filter, selection.Search
	if _, present := criteria["sort"]; present {
		q.Sort = append([]records.QuerySort{}, selection.Sort...)
	}
	for key, v := range body {
		if key == "measure" {
			item, _ := v.(map[string]any)
			var measure presentation.Measure
			if !viewText(item, "op", &measure.Op) || !viewText(item, "field", &measure.Field) || len(item) != 0 {
				return q, records.ErrInvalid
			}
			q.Measure = &measure
			continue
		}
		if key == "fields" || key == "relatedFields" {
			fields, err := decodeQueryFields(v)
			if err != nil {
				return q, err
			}
			if key == "relatedFields" {
				q.RelatedFields = fields
			} else {
				q.Fields = fields
			}
			continue
		}
		if key == "treeSections" || key == "excludeRoots" || key == "includeTotal" || key == "deadlineWeek" || key == "includeAvatar" || key == "includeCover" {
			include, ok := v.(bool)
			if !ok {
				return q, records.ErrInvalid
			}
			switch key {
			case "treeSections":
				q.TreeSections = include
			case "excludeRoots":
				q.ExcludeRoots = include
			case "deadlineWeek":
				q.DeadlineWeek = include
			case "includeAvatar":
				q.IncludeAvatar = &include
			case "includeCover":
				q.IncludeCover = include
			default:
				q.IncludeTotal = include
			}
			continue
		}
		n, ok := v.(json.Number)
		if !ok {
			return q, records.ErrInvalid
		}
		count, err := n.Int64()
		if err != nil || count < 0 || count > math.MaxInt32 {
			return q, records.ErrInvalid
		}
		switch key {
		case "limit":
			if count == 0 {
				return q, records.ErrInvalid
			}
			q.Limit = int(count)
		case "offset":
			q.Offset = int(count)
		default:
			return q, records.ErrInvalid
		}
	}
	if !q.Valid() {
		return q, records.ErrInvalid
	}
	return q, nil
}

func takeBookingBacklog(m map[string]any) (bool, error) {
	raw, exists := m["bookingBacklog"]
	if !exists {
		return false, nil
	}
	value, ok := raw.(bool)
	if !ok {
		return false, records.ErrInvalid
	}
	delete(m, "bookingBacklog")
	return value, nil
}

func takeRebooking(m map[string]any) (*records.Rebooking, error) {
	raw, exists := m["rebook"]
	if !exists {
		return nil, nil
	}
	delete(m, "rebook")
	return decodeRebooking(raw)
}

func decodeRebooking(raw any) (*records.Rebooking, error) {
	choice, _ := raw.(map[string]any)
	booking, ok := decodeVersionedID(choice["booking"])
	performer, valid := decodeVersionedID(choice["performer"])
	if len(choice) != 2 || !ok || !valid {
		return nil, records.ErrInvalid
	}
	return &records.Rebooking{Booking: booking, Performer: performer}, nil
}

func decodeTaskChanges(body map[string]any) ([]tasks.Edit, error) {
	raw, _ := body["changes"].([]any)
	if len(body) != 1 || len(raw) > records.MaxRequestRecords {
		return nil, records.ErrInvalid
	}
	edits := make([]tasks.Edit, 0, len(raw))
	for _, entry := range raw {
		m, _ := entry.(map[string]any)
		pair := m["values"]
		delete(m, "values")
		values, _ := pair.(map[string]any)
		backlog, err := takeBookingBacklog(m)
		if err != nil {
			return nil, err
		}
		rebook, err := takeRebooking(m)
		if err != nil {
			return nil, err
		}
		who, ok := decodeVersionedID(m)
		if !ok {
			return nil, records.ErrInvalid
		}
		edits = append(edits, tasks.Edit{ID: who.ID, Version: who.Version, Values: values, BookingBacklog: backlog, Rebook: rebook})
	}
	if !tasks.ValidEdits(edits) {
		return nil, records.ErrInvalid
	}
	return edits, nil
}

func (h *Handler) executeTask(w http.ResponseWriter, r *http.Request, p iam.Principal, op string) (Result, error) {
	if p.KeyID != "" || r.URL.RawQuery != "" {
		return Result{}, records.ErrInvalid
	}
	body, err := readCommandObject(w, r)
	if err != nil {
		return Result{}, err
	}
	keys := r.Header.Values("Idempotency-Key")
	if op == "task_apply" {
		if len(keys) != 1 || !records.ValidReplayKey(keys[0]) {
			return Result{}, records.ErrInvalid
		}
	} else if len(keys) != 0 {
		return Result{}, records.ErrInvalid
	}
	repo, ok := h.Repository.(tasks.Repository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	ctx := r.Context()
	switch op {
	case "task_query":
		q, err := decodeTaskQuery(body)
		if err != nil {
			return Result{}, err
		}
		page, err := repo.TaskWorkspace(ctx, p, q)
		return Result{200, page}, err
	case "task_seen":
		who, ok := decodeVersionedID(body)
		if !ok {
			return Result{}, records.ErrInvalid
		}
		return Result{Status: 204}, repo.TaskSeen(ctx, p, who.ID, who.Version)
	case "task_contexts":
		var id string
		if !viewText(body, "id", &id) || !records.ValidID(id) {
			return Result{}, records.ErrInvalid
		}
		var offset int64
		if value, ok := body["offset"].(json.Number); ok {
			delete(body, "offset")
			offset, err = value.Int64()
		}
		if err != nil || len(body) != 0 || offset < 0 || offset > math.MaxInt32 {
			return Result{}, records.ErrInvalid
		}
		page, err := repo.TaskContexts(ctx, p, id, int(offset))
		return Result{200, page}, err
	case "task_context":
		var target records.Ref
		remove, ok := body["remove"].(bool)
		delete(body, "remove")
		if !ok || !viewText(body, "object", &target.Object) || !viewText(body, "recordId", &target.ID) {
			return Result{}, records.ErrInvalid
		}
		who, ok := decodeVersionedID(body)
		if !ok {
			return Result{}, records.ErrInvalid
		}
		return Result{Status: 204}, repo.TaskContext(ctx, p, who.ID, who.Version, target, remove)
	case "task_preview", "task_apply":
		edits, err := decodeTaskChanges(body)
		if err != nil {
			return Result{}, err
		}
		if op == "task_preview" {
			page, err := repo.TaskPlan(ctx, p, edits, true)
			return Result{200, page}, err
		}
		raw, err := json.Marshal(struct {
			Op    string
			Edits []tasks.Edit
		}{op, edits})
		if err != nil {
			return Result{}, err
		}
		replay := records.ReplayCommand{Key: keys[0], Object: "Task", Action: "update", ReadRequired: true, Fingerprint: sha256.Sum256(raw)}
		return h.executeReplay(ctx, p, replay, func(pinned *Handler) (Result, error) {
			tx, ok := pinned.Repository.(tasks.Repository)
			if !ok {
				return Result{}, records.ErrUnavailable
			}
			page, err := tx.TaskPlan(ctx, p, edits, false)
			return Result{200, page}, err
		})
	}
	return Result{}, records.ErrInvalid
}
