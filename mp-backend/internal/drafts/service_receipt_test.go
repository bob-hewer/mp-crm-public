package drafts

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type receiptStore struct {
	Store
	state               Snapshot
	beginErr, finishErr error
	begins, finishes    int
	outcome             Outcome
}

func (s *receiptStore) BeginCommit(_ context.Context, owner Owner, _ records.Ref, _ int64) (Frozen, error) {
	s.begins++
	if s.beginErr != nil {
		return Frozen{}, s.beginErr
	}
	return Frozen{Snapshot: s.state, Owner: owner, Token: "claimed"}, nil
}
func (s *receiptStore) FinishCommit(_ context.Context, _ Frozen, outcome Outcome) error {
	s.finishes++
	s.outcome = outcome
	return s.finishErr
}

type receiptRepository struct {
	records.Repository
	row     records.Row
	creates int
}

func (r *receiptRepository) Create(_ context.Context, _ iam.Principal, _ string, _ records.Change) (records.Row, error) {
	r.creates++
	return r.row, nil
}

type receiptBackend struct {
	Backend
	repo    *receiptRepository
	receipt records.MutationResponse
	calls   int
}

func (b *receiptBackend) ReplayDraft(_ context.Context, _ iam.Principal, _ records.Ref, _ int64, m records.Mutation) (records.MutationResponse, error) {
	b.calls++
	if b.receipt.Status != 0 {
		return b.receipt, nil
	}
	out, err := m(b.repo, nil)
	if err == nil {
		b.receipt = out
	}
	return out, err
}

func TestDraftSaveReturnsDurableResultWhenCleanupFails(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
	}{{"Redis unavailable", records.ErrUnavailable}, {"another finalizer holds the token", ErrFrozen}} {
		t.Run(tc.name, func(t *testing.T) {
			state := initial()
			state.Root.Values = map[string]any{"name": "draft"}
			row := records.Row{ID: state.ID, Version: 1, Values: map[string]any{"name": "committed", "count": json.Number("9007199254740991")}}
			cache := &receiptStore{state: state, finishErr: tc.err}
			repo := &receiptRepository{row: row}
			backend := &receiptBackend{repo: repo}
			service := NewService(cache, backend)
			p := iam.Principal{SubjectID: records.NewID()}
			ref := records.Ref{Object: state.Root.Object, ID: state.ID}
			got, err := service.Save(t.Context(), p, ref, 1)
			if err != nil || !reflect.DeepEqual(got, row) || repo.creates != 1 || backend.calls != 1 || cache.begins != 1 || cache.finishes != 1 || cache.outcome != Committed {
				t.Fatalf("save = %#v, %v; creates %d, receipt calls %d, freezes %d, finishes %d", got, err, repo.creates, backend.calls, cache.begins, cache.finishes)
			}
			// On retry the PG receipt still exists even after loss of the Redis service.
			cache.beginErr = records.ErrUnavailable
			got, err = service.Save(t.Context(), p, ref, 1)
			if err != nil || !reflect.DeepEqual(got, row) || repo.creates != 1 || backend.calls != 2 || cache.begins != 2 || cache.finishes != 1 {
				t.Fatalf("receipt replay = %#v, %v; creates %d, receipt calls %d, freezes %d, finishes %d", got, err, repo.creates, backend.calls, cache.begins, cache.finishes)
			}
		})
	}
}
