package recordhttp

import (
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/url"
	"time"

	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func matchOperations(route Route, parts []string) (Route, bool) {
	route.Methods = "POST"
	switch {
	case len(parts) == 2:
		switch parts[1] {
		case "capabilities", "selections", "bulk", "duplicates", "merge", "upsert":
			route.operation = parts[1]
		case "trash", "conflicts":
			route.operation, route.Methods = parts[1], "GET"
		default:
			return Route{}, false
		}
	case len(parts) == 3 && parts[1] == "bulk" && records.ValidID(parts[2]):
		route.operation, route.ID, route.Methods = "status", parts[2], "GET"
	case len(parts) == 3 && records.ValidID(parts[1]):
		route.operation, route.ID = parts[2], parts[1]
		switch route.operation {
		case "comments":
			route.Methods = "GET, POST"
		case "pipeline":
			route.Methods = "GET"
		case "transition", "transition-preview", "lifecycle-preview", "archive", "attachment-tree":
		default:
			return Route{}, false
		}
	case len(parts) == 3 && parts[1] == "trash" && parts[2] == "empty":
		route.operation = "empty"
	case len(parts) == 3 && parts[1] == "trash" && records.ValidID(parts[2]):
		route.operation, route.Methods, route.ID = "trashed", "GET", parts[2]
	case len(parts) == 4 && records.ValidID(parts[1]) && parts[2] == "comments" && records.ValidID(parts[3]):
		route.operation, route.Methods, route.ID, route.commentID = "comments", "PATCH, DELETE", parts[1], parts[3]
	case len(parts) == 4 && parts[1] == "conflicts" && records.ValidID(parts[2]) && parts[3] == "resolve":
		route.operation, route.ID = "resolve", parts[2]
	case len(parts) == 4 && parts[1] == "trash" && records.ValidID(parts[2]) && (parts[3] == "restore" || parts[3] == "purge"):
		route.operation, route.ID = parts[3], parts[2]
	default:
		return Route{}, false
	}
	return route, true
}

func (h *Handler) recordOperation(w http.ResponseWriter, r *http.Request, p iam.Principal, path Route, q url.Values) (Result, error) {
	if path.operation == "comments" {
		return h.comments(w, r, p, path, q)
	}
	keys := r.Header.Values("Idempotency-Key")
	if path.operation != "trash" && path.operation != "conflicts" && path.operation != "pipeline" && len(q) > 0 || r.Method == "GET" && !emptyBody(r) {
		return Result{}, records.ErrInvalid
	}
	var m map[string]any
	var err error
	if r.Method == "POST" {
		m, err = readCommandObject(w, r)
		if err != nil {
			return Result{}, err
		}
	}
	switch path.operation {
	case "archive", "restore", "purge", "bulk", "empty", "upsert", "transition", "transition-preview":
		return h.applyOperation(r, p, path, keys, m)
	}
	if len(keys) > 0 {
		return Result{}, records.ErrInvalid
	}
	ctx := r.Context()
	switch path.operation {
	case "attachment-tree":
		return h.attachmentTree(r, p, path, m)
	case "conflicts", "resolve":
		return h.conflicts(ctx, p, path, q, m)
	case "pipeline":
		before, valid := number(q, "before", 0, 1, records.MaxSafeInteger)
		if !valid || !onlyQuery(q, "before") {
			return Result{}, records.ErrInvalid
		}
		repo, ok := h.Repository.(pipelines.Repository)
		if !ok {
			return Result{}, records.ErrUnavailable
		}
		state, err := repo.Pipeline(ctx, p, records.Ref{Object: path.Object, ID: path.ID}, before)
		return Result{http.StatusOK, state}, err
	case "lifecycle-preview":
		repo, ok := h.Repository.(records.LifecyclePreviewer)
		if !ok {
			return Result{}, records.ErrUnavailable
		}
		version, ok := parseVersion(m["version"])
		action, _ := m["action"].(string)
		values, valid := lifecycleValues(m, action, 2)
		if !ok || !valid || action == "" {
			return Result{}, records.ErrInvalid
		}
		v, err := repo.PreviewLifecycleWithValues(ctx, p, path.Object, path.ID, action, version, values)
		return Result{200, v}, err
	case "duplicates":
		return h.duplicates(ctx, p, path.Object, m)
	case "merge":
		return h.merge(ctx, p, path.Object, m)
	case "catalog", "capabilities":
		repo, ok := h.Repository.(records.CapabilityRepository)
		if !ok {
			return Result{}, records.ErrUnavailable
		}
		if path.operation == "catalog" {
			catalog, err := repo.ObjectCatalog(ctx, p)
			return Result{200, catalog}, err
		}
		trash, err := takeTrash(m)
		ids, ok := recordIDs(m["ids"])
		if err != nil || len(m) != 1 || !ok {
			return Result{}, records.ErrInvalid
		}
		caps, err := repo.Capabilities(ctx, p, path.Object, ids, trash)
		return Result{200, caps}, err
	case "trash", "trashed", "trash_summary":
		repo, ok := h.Repository.(records.TrashRepository)
		if !ok {
			return Result{}, records.ErrUnavailable
		}
		if path.operation == "trash_summary" {
			if p.KeyID != "" {
				return Result{}, records.ErrNotFound
			}
			summary, err := repo.TrashSummary(ctx, p)
			return Result{http.StatusOK, summary}, err
		}
		if path.ID != "" {
			row, err := repo.GetTrash(ctx, p, path.Object, path.ID)
			return Result{200, row}, err
		}
		options, err := listOptions(q)
		if err != nil {
			return Result{}, err
		}
		rows, err := repo.ListTrash(ctx, p, path.Object, options)
		return Result{200, struct {
			Items  []records.TrashedRow `json:"items"`
			Limit  int                  `json:"limit"`
			Offset int                  `json:"offset"`
		}{rows, options.Limit, options.Offset}}, err
	case "selections", "status":
		repo, ok := h.Repository.(records.BatchRepository)
		if !ok {
			return Result{}, records.ErrUnavailable
		}
		if path.operation == "status" {
			report, err := repo.BatchStatus(ctx, p, path.Object, path.ID)
			return Result{200, report}, err
		}
		selection, err := decodeSelection(m)
		if err != nil {
			return Result{}, err
		}
		result, err := repo.SelectRecords(ctx, p, path.Object, selection)
		return Result{201, result}, err
	}
	return Result{}, records.ErrInvalid
}

// Keep the full body intact for the mutation replay fingerprint.
func lifecycleValues(m map[string]any, action string, required int) (map[string]any, bool) {
	raw, found := m["values"]
	if !found {
		return nil, len(m) == required
	}
	values, ok := raw.(map[string]any)
	return values, ok && action == "restore" && len(m) == required+1 && len(values) != 0
}

func takeTrash(m map[string]any) (bool, error) {
	raw, present := m["trash"]
	if !present {
		return false, nil
	}
	delete(m, "trash")
	v, ok := raw.(bool)
	if !ok {
		return false, records.ErrInvalid
	}
	return v, nil
}

func recordIDs(raw any) ([]string, bool) {
	list, ok := raw.([]any)
	if !ok || len(list) > records.MaxRequestRecords {
		return nil, false
	}
	ids := make([]string, len(list))
	for i, x := range list {
		ids[i], ok = x.(string)
		if !ok || !records.ValidID(ids[i]) {
			return nil, false
		}
	}
	return ids, true
}

func decodeSelection(m map[string]any) (records.SelectionRequest, error) {
	var s records.SelectionRequest
	var err error
	s.Trash, err = takeTrash(m)
	if err != nil {
		return s, err
	}
	if x, found := m["exclude"]; found {
		var ok bool
		s.Exclude, ok = recordIDs(x)
		if !ok {
			return s, records.ErrInvalid
		}
		delete(m, "exclude")
	}
	for k := range m {
		if k != "filter" && k != "filterText" && k != "search" {
			return s, records.ErrInvalid
		}
	}
	s.Query, err = decodeQuery(m, false)
	return s, err
}

func parseVersion(value any) (int64, bool) {
	n, ok := value.(json.Number)
	if !ok {
		return 0, false
	}
	v, err := n.Int64()
	return v, err == nil && v > 0 && v <= records.MaxSafeInteger
}

func decodeVersionedID(raw any) (records.VersionedID, bool) {
	pair, _ := raw.(map[string]any)
	id, _ := pair["id"].(string)
	version, ok := parseVersion(pair["version"])
	return records.VersionedID{ID: id, Version: version}, len(pair) == 2 && ok && records.ValidID(id)
}

func decodeBatch(m map[string]any) (records.BatchCommand, error) {
	var b records.BatchCommand
	for k, v := range m {
		var ok bool
		switch k {
		case "mode":
			b.Mode, ok = v.(string)
		case "action":
			b.Action, ok = v.(string)
		case "token":
			b.Token, ok = v.(string)
			ok = ok && records.ValidID(b.Token)
		case "values":
			b.Values, ok = v.(map[string]any)
		case "runAt":
			instant, _ := v.(string)
			var err error
			b.RunAt, err = time.Parse(time.RFC3339, instant)
			ok = err == nil && !b.RunAt.IsZero()
		case "confirm":
			b.Confirm, ok = v.(bool)
			ok = ok && b.Confirm
		case "items":
			items, valid := v.([]any)
			if !valid || len(items) == 0 || len(items) > records.MaxRequestRecords {
				return b, records.ErrInvalid
			}
			for _, item := range items {
				pair, ok := decodeVersionedID(item)
				if !ok {
					return b, records.ErrInvalid
				}
				b.Items = append(b.Items, pair)
			}
			ok = true
		}
		if !ok {
			return b, records.ErrInvalid
		}
	}
	return b, b.Validate()
}

func (h *Handler) applyOperation(r *http.Request, p iam.Principal, path Route, keys []string, m map[string]any) (Result, error) {
	ctx := r.Context()
	action := path.operation
	var perform func(*Handler) (Result, error)
	switch action {
	case "transition", "transition-preview":
		preview := action == "transition-preview"
		version, ok := parseVersion(m["version"])
		revision, _ := m["modelRevision"].(string)
		to, _ := m["to"].(string)
		values, _ := m["values"].(map[string]any)
		if !ok || len(m) != 4 || revision == "" || to == "" || values == nil || preview && len(keys) != 0 {
			return Result{}, records.ErrInvalid
		}
		action = "update"
		cmd := pipelines.Command{ModelRevision: revision, Version: version, To: to, Values: values}
		perform = func(h *Handler) (Result, error) {
			repo, ok := h.Repository.(pipelines.Repository)
			if !ok {
				return Result{}, records.ErrUnavailable
			}
			row, err := repo.Transition(ctx, p, records.Ref{Object: path.Object, ID: path.ID}, cmd, preview)
			return Result{http.StatusOK, row}, err
		}
	case "upsert":
		if p.KeyID == "" {
			return Result{}, records.ErrForbidden
		}
		values, ok := m["values"].(map[string]any)
		if !ok || len(m) != 1 || len(values) == 0 {
			return Result{}, records.ErrInvalid
		}
		perform = func(h *Handler) (Result, error) {
			repo, ok := h.Repository.(records.UpsertRepository)
			if !ok {
				return Result{}, records.ErrUnavailable
			}
			result, err := repo.Upsert(ctx, p, path.Object, values)
			if err != nil {
				return Result{}, err
			}
			if result.Row != nil {
				return Result{http.StatusOK, *result.Row}, nil
			}
			if !records.ValidID(result.ConflictID) {
				return Result{}, records.ErrUnavailable
			}
			return Result{http.StatusAccepted, result}, nil
		}
	case "empty":
		if len(m) != 1 || m["confirm"] != true {
			return Result{}, records.ErrInvalid
		}
		action = "delete"
		perform = func(h *Handler) (Result, error) {
			repo, ok := h.Repository.(records.TrashRepository)
			if !ok {
				return Result{}, records.ErrUnavailable
			}
			report, err := repo.EmptyTrash(ctx, p, path.Object)
			if report.JobID != "" {
				return Result{http.StatusCreated, report}, err
			}
			return Result{http.StatusOK, report}, err
		}
	case "bulk":
		if _, scheduled := m["runAt"]; scheduled && p.KeyID != "" {
			return Result{}, records.ErrInvalid
		}
		command, err := decodeBatch(m)
		if err != nil {
			return Result{}, err
		}
		action = command.Permission()
		perform = func(h *Handler) (Result, error) {
			repo, ok := h.Repository.(records.BatchRepository)
			if !ok {
				return Result{}, records.ErrUnavailable
			}
			report, err := repo.ApplyBatch(ctx, p, path.Object, command)
			if command.Mode == "chunked" {
				return Result{201, report}, err
			}
			return Result{200, report}, err
		}
	default:
		version, ok := parseVersion(m["version"])
		if !ok {
			return Result{}, records.ErrInvalid
		}
		var values map[string]any
		if action == "purge" {
			if len(m) != 2 || m["confirm"] != true {
				return Result{}, records.ErrInvalid
			}
			action = "delete"
		} else if values, ok = lifecycleValues(m, action, 1); !ok {
			return Result{}, records.ErrInvalid
		}
		perform = func(h *Handler) (Result, error) {
			repo, ok := h.Repository.(records.TrashRepository)
			if !ok {
				return Result{}, records.ErrUnavailable
			}
			switch path.operation {
			case "restore":
				row, err := repo.RestoreWithValues(ctx, p, path.Object, path.ID, version, values)
				return Result{200, row}, err
			case "purge":
				return Result{204, nil}, repo.Purge(ctx, p, path.Object, path.ID, version)
			default:
				return Result{204, nil}, repo.Archive(ctx, p, path.Object, path.ID, version)
			}
		}
	}
	if len(keys) == 0 {
		return perform(h)
	}
	if len(keys) != 1 || !records.ValidReplayKey(keys[0]) {
		return Result{}, records.ErrInvalid
	}
	raw, err := json.Marshal([]any{r.Method, r.URL.Path, p.KeyID, m})
	if err != nil {
		return Result{}, err
	}
	replay := records.ReplayCommand{Key: keys[0], Object: path.Object, Action: action, ReadRequired: path.operation != "archive", Fingerprint: sha256.Sum256(raw)}
	return h.executeReplay(ctx, p, replay, perform)
}
