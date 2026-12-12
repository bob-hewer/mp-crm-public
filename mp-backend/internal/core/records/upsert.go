package records

import (
	"context"

	"mpcrm/internal/core/access"
)

// UpsertResult returns either the committed active row or an opaque receipt
// for a submitted conflict. Conflict responses never include candidate rows.
type UpsertResult struct {
	Row        *Row   `json:"-"`
	ConflictID string `json:"conflictId,omitempty"`
}

type UpsertRepository interface {
	Upsert(ctx context.Context, p access.Principal, object string, values map[string]any) (UpsertResult, error)
}
