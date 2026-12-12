package records

import (
	"context"
	"fmt"
	"time"

	"mpcrm/internal/core/access"
)

var ErrInUse = fmt.Errorf("%w: record has a required dependency", ErrConflict)

// TrashedRow is a read projection of a tombstone. DeletedAt is lifecycle
// metadata, independent of the user-defined fields and their access rules.
type TrashedRow struct {
	Row
	DeletedAt time.Time `json:"deletedAt"`
}

type TrashRepository interface {
	ListTrash(context.Context, access.Principal, string, int, int) ([]TrashedRow, error)
	GetTrash(context.Context, access.Principal, string, string) (TrashedRow, error)
	Archive(context.Context, access.Principal, string, string, int64) error
	Restore(context.Context, access.Principal, string, string, int64) (Row, error)
	Purge(context.Context, access.Principal, string, string, int64) error
}
