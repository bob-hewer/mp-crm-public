package drafts

import (
	"context"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
)

type projectionStore struct {
	Store
	state Snapshot
}

func (s projectionStore) Get(context.Context, Owner, records.Ref) (Snapshot, error) {
	return s.state, nil
}

type projectionBackend struct {
	Backend
	inspections, projections int
	conflicts                []records.DraftVersionConflict
}

func (b *projectionBackend) InspectDraft(context.Context, access.Principal, records.Node, []records.Node) ([]records.DraftVersionConflict, error) {
	b.inspections++
	return b.conflicts, nil
}

func (b *projectionBackend) ProjectDraft(context.Context, access.Principal, records.Node, []records.Node, map[records.Ref]map[string]any, ...string) (records.DraftProjection, error) {
	b.projections++
	return records.DraftProjection{Preview: []records.DraftResult{{Values: map[string]any{"total": "5"}}}}, nil
}

func TestDraftQueryInputSkipsProjectionOnly(t *testing.T) {
	ctx := t.Context()
	state := initial()
	backend := &projectionBackend{}
	service := NewService(projectionStore{state: state}, backend)
	p := access.Principal{SubjectID: records.NewID()}
	ref := records.Ref{Object: state.Root.Object, ID: state.ID}
	input, err := service.QueryInput(ctx, p, ref)
	if err != nil || input.Revision != state.Revision || len(input.Preview) != 0 || backend.inspections != 1 || backend.projections != 0 {
		t.Fatal(input, backend, err)
	}
	view, err := service.Get(ctx, p, ref)
	if err != nil || len(view.Preview) != 1 || backend.inspections != 2 || backend.projections != 1 {
		t.Fatal(view, backend, err)
	}
	backend.conflicts = []records.DraftVersionConflict{{ID: records.NewID(), ExpectedVersion: 1, CurrentVersion: 2}}
	input, err = service.QueryInput(ctx, p, ref)
	if err != nil || len(input.Conflicts) != 1 || backend.inspections != 3 || backend.projections != 1 {
		t.Fatal(input, backend, err)
	}
	view, err = service.Get(ctx, p, ref)
	if err != nil || len(view.Preview) != 0 || len(view.Conflicts) != 1 || backend.inspections != 4 || backend.projections != 1 {
		t.Fatal(view, backend, err)
	}
}
