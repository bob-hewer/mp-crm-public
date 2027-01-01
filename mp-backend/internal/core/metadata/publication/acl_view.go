package publication

import (
	"context"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// ObjectACL retrieves one published policy and its available scopes without
// loading files or projecting the object manager's complete catalog.
func (s *Service) ObjectACL(ctx context.Context, object string) (metadata.ACLView, error) {
	if err := ctx.Err(); err != nil {
		return metadata.ACLView{}, err
	}
	c := s.Snapshot()
	if c == nil {
		return metadata.ACLView{}, records.ErrUnavailable
	}
	policy, exists := c.ObjectACL(object)
	if !exists {
		return metadata.ACLView{}, records.ErrNotFound
	}
	return metadata.ACLView{ProtectedRoleIDs: c.ProtectedRoleIDs(), Revision: c.Digest(), ObjectACL: policy}, nil
}
