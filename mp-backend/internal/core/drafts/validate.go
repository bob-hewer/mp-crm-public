package drafts

import (
	"context"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
)

// Validate reads one owner-scoped revision. Even a successful check leaves
// draft storage and generated value reservations untouched.
func (s *Service) Validate(ctx context.Context, p access.Principal, ref records.Ref, rev int64, delta records.DraftPatch, final bool) (records.ValidationResult, error) {
	backend, ok := s.backend.(records.EditorRepository)
	if !ok {
		return records.ValidationResult{}, records.ErrUnavailable
	}
	state, err := s.cache.Get(ctx, ForPrincipal(p), ref)
	if err != nil {
		return records.ValidationResult{}, err
	}
	if state.Revision != rev {
		return records.ValidationResult{}, ErrRevision
	}
	candidate, _, err := PreparePatch(state, delta)
	if err != nil {
		return records.ValidationResult{}, err
	}
	if err = newNodesOnly(candidate.Related); err != nil {
		return records.ValidationResult{}, err
	}
	var selected map[records.Ref]map[string]any
	if !final {
		selected = selectedInputs(ref, delta)
	}
	result, err := backend.ValidateEdits(ctx, p, candidate.Root, candidate.Related, selected)
	if err != nil {
		return records.ValidationResult{}, err
	}
	result.Revision = rev
	return result, nil
}

func selectedInputs(ref records.Ref, delta records.DraftPatch) map[records.Ref]map[string]any {
	selected := map[records.Ref]map[string]any{ref: delta.Values}
	for _, n := range delta.Related {
		selected[records.Ref{Object: n.Object, ID: n.ID}] = n.Values
	}
	return selected
}
