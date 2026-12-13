package records

import (
	"context"

	"mpcrm/internal/core/access"
)

// ValidationResult describes the proposed graph. It never advances the
// accepted record version or draft revision.
type ValidationResult struct {
	DraftProjection
	SchemaRevision string `json:"schemaRevision"`
	Version        int64  `json:"version,omitempty"`
	Revision       int64  `json:"revision,omitempty"`
}
type EditorRepository interface {
	ValidateEdits(context.Context, access.Principal, Node, []Node, map[Ref]map[string]any) (ValidationResult, error)
	CheckMembership(context.Context, access.Principal, Ref, int64, []MembershipEdit) (ValidationResult, error)
	ApplyMembership(context.Context, access.Principal, Ref, int64, []MembershipEdit) (Row, error)
}
