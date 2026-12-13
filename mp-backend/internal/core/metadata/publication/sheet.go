package publication

import (
	"context"
	"encoding/json"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// PreviewObjects compiles against the same base and protected sources as
// SubmitAs. Possession of this candidate cannot activate a catalog.
func (s *Service) PreviewObjects(ctx context.Context, expected string, objects map[string]json.RawMessage) (*metadata.Catalog, error) {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	next, _, err := s.schemaCandidate(ctx, SchemaChange{Version: 1, Base: expected, Objects: objects})
	return next, err
}

// SubmitSheetImport publishes new fields and stages the complete job together.
// A matching database revision after a failed commit only establishes which
// catalog to activate. It cannot prove which user's job was accepted.
func (s *Service) SubmitSheetImport(ctx context.Context, p access.Principal, base string, objects map[string]json.RawMessage, sheet bulk.SheetJob) (jobs.Job, error) {
	if s.db.PublishSheetImport == nil {
		return jobs.Job{}, records.ErrUnavailable
	}
	var accepted jobs.Job
	var stageErr error
	_, err := s.submitObjects(ctx, base, objects, func(next *metadata.Catalog, expected string) error {
		revision, _ := bulk.SheetPolicy(sheet.Request.Payload)
		if revision != next.Digest() || revision == expected {
			return metadata.ErrRevisionConflict
		}
		accepted, stageErr = s.db.PublishSheetImport(ctx, next, expected, p, sheet)
		return stageErr
	})
	if err != nil {
		return jobs.Job{}, err
	}
	if stageErr != nil {
		return jobs.Job{}, stageErr
	}
	if accepted.SubjectID != p.SubjectID || !records.ValidID(accepted.ID) {
		return jobs.Job{}, records.ErrUnavailable
	}
	return accepted, nil
}
