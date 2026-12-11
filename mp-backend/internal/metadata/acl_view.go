package metadata

import (
	"context"

	"mpcrm/internal/core/records"
)

// ObjectACL retrieves one published policy and its available scopes without
// loading files or projecting the object manager's complete catalog.
func (s *Service) ObjectACL(ctx context.Context, object string) (records.ObjectACL, error) {
	if err := ctx.Err(); err != nil {
		return records.ObjectACL{}, err
	}
	c := s.Snapshot()
	if c == nil {
		return records.ObjectACL{}, records.ErrUnavailable
	}
	policy, exists := c.ObjectACL(object)
	if !exists {
		return records.ObjectACL{}, records.ErrNotFound
	}
	return policy, nil
}
