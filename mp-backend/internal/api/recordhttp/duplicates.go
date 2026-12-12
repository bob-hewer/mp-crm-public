package recordhttp

import (
	"context"
	"net/http"
	"net/url"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func (h *Handler) duplicates(ctx context.Context, p iam.Principal, object string, m map[string]any) (Result, error) {
	values, ok := m["values"].(map[string]any)
	if !ok || len(values) == 0 {
		return Result{}, records.ErrInvalid
	}
	var exclude string
	if raw, exists := m["excludeId"]; exists {
		exclude, ok = raw.(string)
		if !ok || !records.ValidID(exclude) {
			return Result{}, records.ErrInvalid
		}
		delete(m, "excludeId")
	}
	if len(m) != 1 {
		return Result{}, records.ErrInvalid
	}
	repo, ok := h.Repository.(records.DuplicateRepository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	matches, err := repo.Duplicates(ctx, p, object, values, exclude)
	if err != nil {
		return Result{}, err
	}
	if matches == nil {
		matches = []records.DuplicateMatch{}
	}
	return Result{http.StatusOK, struct {
		Items []records.DuplicateMatch `json:"items"`
	}{matches}}, nil
}

func (h *Handler) merge(ctx context.Context, p iam.Principal, object string, m map[string]any) (Result, error) {
	target, validTarget := decodeVersionedID(m["target"])
	source, validSource := decodeVersionedID(m["source"])
	confirm, ok := m["confirm"].(bool)
	if !ok || !validTarget || !validSource || source.ID == target.ID {
		return Result{}, records.ErrInvalid
	}
	cmd := records.MergeCommand{Target: target, Source: source, Confirm: confirm}
	if raw, present := m["values"]; present {
		cmd.Values, ok = raw.(map[string]any)
		if !ok {
			return Result{}, records.ErrInvalid
		}
		delete(m, "values")
	}
	if len(m) != 3 {
		return Result{}, records.ErrInvalid
	}
	repo, ok := h.Repository.(records.MergeRepository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	result, err := repo.Merge(ctx, p, object, cmd)
	return Result{http.StatusOK, result}, err
}

func (h *Handler) conflicts(ctx context.Context, p iam.Principal, path Route, q url.Values, m map[string]any) (Result, error) {
	if p.KeyID != "" {
		return Result{}, records.ErrForbidden
	}
	repo, ok := h.Repository.(records.ConflictRepository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	if path.operation == "resolve" {
		target, valid := decodeVersionedID(m["target"])
		values, hasValues := m["values"].(map[string]any)
		if len(m) != 2 || !valid || !hasValues {
			return Result{}, records.ErrInvalid
		}
		row, err := repo.ResolveConflict(ctx, p, path.Object, path.ID, target, values)
		return Result{http.StatusOK, row}, err
	}
	limit, validLimit := number(q, "limit", records.DefaultPageSize, 1, records.MaxRequestRecords)
	offset, validOffset := number(q, "offset", 0, 0, 1<<31-1)
	if !onlyQuery(q, "state", "limit", "offset") || !validLimit || !validOffset {
		return Result{}, records.ErrInvalid
	}
	if state, exists := q["state"]; exists && (len(state) != 1 || state[0] != "open" && state[0] != "resolved") {
		return Result{}, records.ErrInvalid
	}
	items, err := repo.ListConflicts(ctx, p, path.Object, q.Get("state") == "resolved", int(limit), int(offset))
	if err != nil {
		return Result{}, err
	}
	if items == nil {
		items = []records.UpsertConflict{}
	}
	return Result{http.StatusOK, struct {
		Items  []records.UpsertConflict `json:"items"`
		Limit  int64                    `json:"limit"`
		Offset int64                    `json:"offset"`
	}{items, limit, offset}}, nil
}
