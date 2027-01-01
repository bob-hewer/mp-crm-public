package publication

import (
	"context"

	"mpcrm/internal/core/metadata"
)

// WithSystemPublication holds the normal publication fence from snapshot
// selection to activation. A preview returns no committed catalog.
func (s *Service) WithSystemPublication(ctx context.Context, apply func(*metadata.Catalog) (*metadata.Catalog, error)) error {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	c := s.Snapshot()
	if c == nil || c.Layers() == nil {
		return ErrMigrationRequired
	}
	next, err := apply(c)
	if err == nil && next != nil {
		s.activate(next)
	}
	return err
}
