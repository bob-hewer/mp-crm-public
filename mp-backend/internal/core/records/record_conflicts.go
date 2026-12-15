package records

import (
	"context"
	"time"

	"mpcrm/internal/core/access"
)

type ConflictReason string

const (
	MultipleMatches ConflictReason = "multiple_matches"
	ContactMismatch ConflictReason = "contact_mismatch"
	KeyOccupied     ConflictReason = "key_occupied"
)

type UpsertConflict struct {
	Reason     ConflictReason `json:"reason"`
	ActorID    string         `json:"actorId"`
	ID         string         `json:"id"`
	CreatedAt  time.Time      `json:"createdAt"`
	Values     map[string]any `json:"values"`
	ResolvedAt *time.Time     `json:"resolvedAt,omitempty"`
	TargetID   string         `json:"targetId,omitempty"`
}
type ConflictRepository interface {
	ListConflicts(context.Context, access.Principal, string, bool, int, int) ([]UpsertConflict, error)
	ResolveConflict(context.Context, access.Principal, string, string, VersionedID, map[string]any) (Row, error)
}
