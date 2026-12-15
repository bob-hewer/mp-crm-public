package records

import (
	"context"

	"mpcrm/internal/core/access"
)

// Each match describes one complete key, even if several keys match one row.
type DuplicateMatch struct {
	ID      string   `json:"id"`
	Version int64    `json:"version"`
	Fields  []string `json:"fields"`
	Unique  bool     `json:"unique"`
	GroupID int64    `json:"groupId,omitempty"`
}

// ImportCheck retains the proposed input even when a decision omits a row
// from insertion. Matches is keyed by source UUID. A unique match with no
// fields denotes an existing record with that exact UUID.
type ImportCheck struct {
	Rows    []Node
	Matches map[string][]DuplicateMatch
}

type DuplicateRepository interface {
	Duplicates(context.Context, access.Principal, string, map[string]any, string) ([]DuplicateMatch, error)
}

type MergeCommand struct {
	Target, Source VersionedID
	Values         map[string]any
	Confirm        bool
}

type MergeResult struct {
	TargetWasTrashed bool           `json:"targetWasTrashed"`
	SourceWasTrashed bool           `json:"sourceWasTrashed"`
	SuggestedValues  map[string]any `json:"suggestedValues"`
	Target           Row            `json:"target"`
	Source           Row            `json:"source"`
	Linked           int            `json:"linked"`
	Applied          bool           `json:"applied"`
}

type MergeRepository interface {
	Merge(context.Context, access.Principal, string, MergeCommand) (MergeResult, error)
}
