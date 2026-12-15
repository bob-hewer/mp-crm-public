package postgres

import (
	"context"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/storage"
)

// CanAccessStorage shares the resource ACL evaluator used by the rest of the
// application. Both the accepted policy revision and the key are checked live.
func (r *RecordRepository) CanAccessStorage(ctx context.Context, p access.Principal, purpose, op string) (bool, error) {
	action, scope, ok := storage.TransferPermission(purpose, op)
	if !ok {
		return false, nil
	}
	return r.resourceAccess(ctx, p, "files", purpose, action, scope)
}
