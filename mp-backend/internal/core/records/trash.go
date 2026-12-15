package records

import (
	"context"
	"fmt"
	"time"

	"mpcrm/internal/core/access"
)

var ErrRestoreUnique = fmt.Errorf("%w: a unique value is already in use", ErrConflict)

var ErrInUse = fmt.Errorf("%w: record has a required dependency", ErrConflict)

// TrashedRow is a read projection of a tombstone. DeletedAt is lifecycle
// metadata, independent of the user-defined fields and their access rules.
type TrashedRow struct {
	Row
	DeletedAt time.Time `json:"deletedAt"`
}

type TrashCount struct {
	Object string `json:"object"`
	Total  int64  `json:"total"`
}

type TrashSummary struct {
	Items []TrashCount `json:"items"`
}

type TrashRepository interface {
	TrashSummary(context.Context, access.Principal) (TrashSummary, error)
	ListTrash(context.Context, access.Principal, string, ListOptions) ([]TrashedRow, error)
	GetTrash(context.Context, access.Principal, string, string) (TrashedRow, error)
	Archive(context.Context, access.Principal, string, string, int64) error
	Restore(context.Context, access.Principal, string, string, int64) (Row, error)
	RestoreWithValues(context.Context, access.Principal, string, string, int64, map[string]any) (Row, error)
	Purge(context.Context, access.Principal, string, string, int64) error
	EmptyTrash(context.Context, access.Principal, string) (BatchResult, error)
}

var ErrCascadeLimit = fmt.Errorf("%w: too many records in cascade", ErrConflict)

type LifecyclePreview struct {
	Total  int            `json:"total"`
	Counts map[string]int `json:"counts"`
}
type LifecyclePreviewer interface {
	PreviewLifecycleWithValues(context.Context, access.Principal, string, string, string, int64, map[string]any) (LifecyclePreview, error)
}
