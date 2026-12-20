package drafts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

type Backend interface {
	ProjectDraft(context.Context, access.Principal, records.Node, []records.Node, map[records.Ref]map[string]any, ...string) (records.DraftProjection, error)
	InspectDraft(context.Context, access.Principal, records.Node, []records.Node) ([]records.DraftVersionConflict, error)
	CanOpenDraft(context.Context, access.Principal, string, ...string) error
	PreviewDraft(context.Context, access.Principal, records.Node, []records.Node, map[records.Ref]map[string]any, ...string) ([]records.FieldError, error)
	// ReplayDraft reports the outcome of the whole transaction, including its receipt.
	ReplayDraft(context.Context, access.Principal, records.Ref, int64, records.TaskDraftSave, records.Mutation) (records.MutationResponse, Outcome, error)
}

// Generated values live outside the editable JSON. Only explicit writes
// reserve them. Reads and query previews never advance a counter.
type ReservationBackend interface {
	ReserveDraft(context.Context, access.Principal, Snapshot) error
	ReleaseDraft(context.Context, access.Principal, records.Ref) error
}

type Service struct {
	cache   Store
	backend Backend
}

func NewService(cache Store, backend Backend) *Service { return &Service{cache, backend} }
func view(s Snapshot) records.DraftView {
	return records.DraftView{ID: s.ID, Revision: s.Revision, Values: s.Root.Values, Related: s.Related}
}

// Reject versioned nodes even in previously cached forms. Linking to a
// saved ID is an assignment on the new node, not an edit of the target.
func newNodesOnly(nodes []records.Node) error {
	for _, n := range nodes {
		if n.Version != 0 {
			return records.ErrInvalid
		}
	}
	return nil
}
func (s *Service) Open(ctx context.Context, p access.Principal, object, key string, relatedFields ...string) (records.DraftView, error) {
	if err := s.backend.CanOpenDraft(ctx, p, object, relatedFields...); err != nil {
		return records.DraftView{}, err
	}
	state, err := s.cache.Allocate(ctx, ForPrincipal(p), object, key)
	if err != nil {
		return records.DraftView{}, err
	}
	if b, ok := s.backend.(ReservationBackend); ok {
		if err := b.ReserveDraft(ctx, p, state); err != nil {
			return records.DraftView{}, err
		}
	}
	result := view(state)
	result.DraftProjection, err = s.backend.ProjectDraft(ctx, p, state.Root, state.Related, nil, relatedFields...)
	return result, err
}

// QueryInput checks ownership, read access and stored versions just like Get.
// The query transaction resolves only the requested source dependencies.
func (s *Service) QueryInput(ctx context.Context, p access.Principal, ref records.Ref) (records.DraftView, error) {
	return s.read(ctx, p, ref, false)
}

func (s *Service) Get(ctx context.Context, p access.Principal, ref records.Ref, relatedFields ...string) (records.DraftView, error) {
	return s.read(ctx, p, ref, true, relatedFields...)
}

func (s *Service) read(ctx context.Context, p access.Principal, ref records.Ref, project bool, relatedFields ...string) (records.DraftView, error) {
	state, err := s.cache.Get(ctx, ForPrincipal(p), ref)
	if err != nil {
		return records.DraftView{}, err
	}
	if err = newNodesOnly(state.Related); err != nil {
		return records.DraftView{}, err
	}
	conflicts, err := s.backend.InspectDraft(ctx, p, state.Root, state.Related)
	if err != nil {
		return records.DraftView{}, err
	}
	result := view(state)
	result.Conflicts = conflicts
	if project && len(conflicts) == 0 {
		result.DraftProjection, err = s.backend.ProjectDraft(ctx, p, state.Root, state.Related, nil, relatedFields...)
	}
	return result, err
}
func (s *Service) Patch(ctx context.Context, p access.Principal, ref records.Ref, revision int64, delta records.DraftPatch, relatedFields ...string) (records.DraftView, error) {
	owner := ForPrincipal(p)
	state, err := s.cache.Get(ctx, owner, ref)
	if err != nil {
		return records.DraftView{}, err
	}
	if state.Revision != revision {
		return records.DraftView{}, ErrRevision
	}
	candidate, prepared, err := PreparePatch(state, delta)
	if err != nil {
		return records.DraftView{}, err
	}
	if err = newNodesOnly(candidate.Related); err != nil {
		return records.DraftView{}, err
	}
	selected := selectedInputs(ref, delta)
	issues, err := s.backend.PreviewDraft(ctx, p, candidate.Root, candidate.Related, selected, relatedFields...)
	if err != nil {
		return records.DraftView{}, err
	}
	if len(issues) > 0 {
		errs := make([]error, len(issues))
		for i := range issues {
			errs[i] = &issues[i]
		}
		return records.DraftView{}, errors.Join(errs...)
	}
	if b, ok := s.backend.(ReservationBackend); ok {
		if err := b.ReserveDraft(ctx, p, candidate); err != nil {
			return records.DraftView{}, err
		}
	}
	result := view(candidate)
	result.DraftProjection, err = s.backend.ProjectDraft(ctx, p, candidate.Root, candidate.Related, selected, relatedFields...)
	if err != nil {
		return records.DraftView{}, err
	}
	// Refuse a range violation caused by this blur before advancing the
	// accepted revision. Existing issues elsewhere stay in the projection.
	var overflows []error
	for i := range result.Issues {
		problem := &result.Issues[i]
		if problem.Code == "calculation_overflow" && len(problem.CausedBy) > 0 {
			overflows = append(overflows, problem)
		}
	}
	if len(overflows) > 0 {
		return records.DraftView{}, errors.Join(overflows...)
	}
	if err := s.cache.CommitPatch(ctx, owner, prepared); err != nil {
		return records.DraftView{}, err
	}
	return result, nil
}
func (s *Service) Discard(ctx context.Context, p access.Principal, ref records.Ref, revision int64) error {
	if err := s.backend.CanOpenDraft(ctx, p, ref.Object); err != nil {
		return err
	}
	if err := s.cache.Discard(ctx, ForPrincipal(p), ref, revision); err != nil {
		return err
	}
	if b, ok := s.backend.(ReservationBackend); ok {
		return b.ReleaseDraft(ctx, p, ref)
	}
	return nil
}
func (s *Service) Save(ctx context.Context, p access.Principal, ref records.Ref, revision int64) (records.Row, error) {
	return s.save(ctx, p, ref, revision, records.TaskDraftSave{})
}

// The transaction owning the draft receipt also resolves the card's task
// hierarchy. Only explicitly created card tasks use this operation.
type crmTaskWriter interface {
	CreateCRMSubtask(records.Ref, records.Change) (records.Row, error)
}

// A task created from a card must remain attached to its originating
// record even when the user elects to defer the automatic reservation.
func (s *Service) SaveTask(ctx context.Context, p access.Principal, ref records.Ref, revision int64, options records.TaskDraftSave) (records.Row, error) {
	target := options.Context
	if ref.Object != "Task" || p.KeyID != "" || options == (records.TaskDraftSave{}) ||
		target != (records.Ref{}) && (!metadata.ValidObjectKey(target.Object) || !records.ValidID(target.ID)) {
		return records.Row{}, records.ErrInvalid
	}
	return s.save(ctx, p, ref, revision, options)
}

func (s *Service) save(ctx context.Context, p access.Principal, ref records.Ref, revision int64, options records.TaskDraftSave) (records.Row, error) {
	target := options.Context
	owner := ForPrincipal(p)
	var frozen Frozen
	result, outcome, err := s.backend.ReplayDraft(ctx, p, ref, revision, options, func(tx records.Repository, catalog *metadata.Catalog) (records.MutationResponse, error) {
		var err error
		// Replay reserves the receipt before the graph is frozen. A retry
		// that finds a committed receipt needs no surviving Redis state.
		frozen, err = s.cache.BeginCommit(ctx, owner, ref, revision)
		if err != nil {
			return records.MutationResponse{}, err
		}
		if err = newNodesOnly(frozen.Related); err != nil {
			return records.MutationResponse{}, err
		}
		change := records.Change{BookingBacklog: options.BookingBacklog, ID: ref.ID, Values: frozen.Root.Values, Related: frozen.Related}
		var row records.Row
		if target == (records.Ref{}) {
			row, err = tx.Create(ctx, p, ref.Object, change)
		} else {
			if !catalog.TasksEnabled(target.Object) {
				return records.MutationResponse{}, records.ErrInvalid
			}
			writer, ok := tx.(crmTaskWriter)
			if !ok {
				return records.MutationResponse{}, records.ErrUnavailable
			}
			row, err = writer.CreateCRMSubtask(target, change)
		}
		if err != nil {
			return records.MutationResponse{}, err
		}
		raw, err := json.Marshal(row)
		return records.MutationResponse{Status: 201, Body: raw}, err
	})
	if err != nil {
		if outcome == RolledBack && frozen.Token != "" {
			// A later finalizer may already have taken over. The token comparison
			// prevents thawing its graph. Finish even if the request was canceled.
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			if thaw := s.cache.FinishCommit(cleanup, frozen, RolledBack); thaw != nil &&
				!errors.Is(thaw, ErrFrozen) && !errors.Is(thaw, ErrRevision) && !errors.Is(thaw, records.ErrNotFound) {
				return records.Row{}, thaw
			}
		}
		return records.Row{}, err
	}
	// A crash between databases must never turn a committed record into a
	// mutable draft. A receipt replay can complete cleanup after that crash.
	if frozen.Token == "" {
		frozen, _ = s.cache.BeginCommit(ctx, owner, ref, revision)
	}
	if frozen.Token != "" {
		// Once the receipt exists the outcome is known even if Redis is down.
		// The frozen input cannot be edited; retry or TTL handles cleanup.
		_ = s.cache.FinishCommit(ctx, frozen, Committed)
	}
	var row records.Row
	decoder := json.NewDecoder(bytes.NewReader(result.Body))
	decoder.UseNumber()
	if decoder.Decode(&row) != nil {
		return records.Row{}, records.ErrUnavailable
	}
	return row, nil
}
