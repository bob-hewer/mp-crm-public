package publication

import (
	"context"
	"encoding/json"
	"errors"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

const SchemaPlanKind = "schema_plan"

type SchemaChange struct {
	Version int                        `json:"version"`
	Base    string                     `json:"base"`
	Target  string                     `json:"target"`
	Objects map[string]json.RawMessage `json:"objects"`
}

// Activation keeps the source journal, SQL acceptance and local cache swap
// in the normal publisher. Only the final step can invoke it.
type Activation func(publish func(*metadata.Catalog, string) error) error

type SchemaPlans interface {
	QueueSchemaChange(context.Context, access.Principal, *metadata.Catalog, *metadata.Catalog, SchemaChange) (jobs.Job, error)
	ApplySchemaStep(context.Context, jobs.Job, *metadata.Catalog, *metadata.Catalog, Activation) (jobs.Step, error)
}

func (s *Service) schemaCandidate(ctx context.Context, change SchemaChange) (*metadata.Catalog, Activation, error) {
	src, changes, err := s.prepareObjects(ctx, change.Base, change.Objects)
	if err != nil {
		return nil, nil, err
	}
	disk, err := src.candidate(Changes{})
	if err != nil {
		return nil, nil, err
	}
	if disk.Digest() != change.Base {
		return nil, nil, metadata.ErrRevisionConflict
	}
	next, err := src.candidate(changes)
	if err != nil {
		return nil, nil, invalidChange(err)
	}
	if next.Digest() == change.Base {
		return nil, nil, metadata.ErrInvalidChange
	}
	if change.Target != "" && next.Digest() != change.Target {
		return nil, nil, metadata.ErrRevisionConflict
	}
	return next, func(publish func(*metadata.Catalog, string) error) error {
		_, err := s.save(ctx, src, change.Base, changes, publish)
		return err
	}, nil
}

func (s *Service) QueueAs(ctx context.Context, actor access.Principal, expected string, objects map[string]json.RawMessage) (jobs.Job, error) {
	if s.db.SchemaPlans == nil {
		return jobs.Job{}, records.ErrUnavailable
	}
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	change := SchemaChange{Version: 1, Base: expected, Objects: objects}
	next, _, err := s.schemaCandidate(ctx, change)
	if err != nil {
		return jobs.Job{}, err
	}
	change.Target = next.Digest()
	return s.db.SchemaPlans.QueueSchemaChange(ctx, actor, s.Snapshot(), next, change)
}

func (s *Service) RegisterSchemaPlans(r *jobs.Registry) {
	r.Register(bulk.Group, SchemaPlanKind, s.RunSchemaPlan, nil)
}

func (s *Service) RunSchemaPlan(ctx context.Context, j jobs.Job) (jobs.Step, error) {
	var change SchemaChange
	if j.Group != bulk.Group || j.Kind != SchemaPlanKind || !records.ValidID(j.SubjectID) ||
		json.Unmarshal(j.Payload, &change) != nil || change.Version != 1 || change.Target == "" || len(change.Objects) == 0 {
		return jobs.Step{}, jobs.ErrPermanent
	}
	if s.db.SchemaPlans == nil {
		return jobs.Step{}, records.ErrUnavailable
	}
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	next, activate, err := s.schemaCandidate(ctx, change)
	var step jobs.Step
	if err == nil {
		step, err = s.db.SchemaPlans.ApplySchemaStep(ctx, j, s.Snapshot(), next, activate)
	}
	if errors.Is(err, metadata.ErrRevisionConflict) || errors.Is(err, metadata.ErrInvalidChange) || errors.Is(err, metadata.ErrChangeForbidden) || errors.Is(err, records.ErrForbidden) || errors.Is(err, access.ErrInvalidCredential) {
		err = errors.Join(jobs.ErrPermanent, err)
	}
	return step, err
}
