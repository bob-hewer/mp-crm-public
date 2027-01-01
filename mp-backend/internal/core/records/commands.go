// The record command contract is shared by the browser and integration adapters.
package records

import (
	"context"
	"errors"
	"fmt"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/records/identity"
)

var (
	ErrInvalid           = errors.New("invalid record command")
	ErrNotFound          = errors.New("record not found")
	ErrForbidden         = errors.New("record operation is forbidden")
	ErrConflict          = errors.New("record conflict")
	ErrUnavailable       = errors.New("record storage unavailable")
	ErrVersionConflict   = fmt.Errorf("%w: record version changed", ErrConflict)
	ErrReplayKeyConflict = fmt.Errorf("%w: idempotency key already used for a different command", ErrConflict)
)

// MaxRelated bounds newly attached nodes per transaction in both transports and storage.
const MaxRelated = 127

// RelationAccess describes a projected link, never a permission to edit it.
type RelationAccess struct {
	Avatar  *fieldtypes.ImageVariant `json:"avatar,omitempty"`
	Cover   *fieldtypes.ImageVariant `json:"cover,omitempty"`
	CanOpen bool                     `json:"canOpen"`
}

type WorkflowTask struct {
	RunID     string `json:"runId,omitempty"`
	CanCancel bool   `json:"canCancel,omitempty"`
}
type Row struct {
	WorkflowTask      *WorkflowTask             `json:"workflowTask,omitempty"`
	ColumnRules       *ColumnRules              `json:"columnRules,omitempty"`
	BookingActions    []string                  `json:"bookingActions,omitempty"`
	BookingRestricted bool                      `json:"bookingRestricted,omitempty"`
	RelatedValues     map[string]any            `json:"relatedValues,omitempty"`
	Avatar            *fieldtypes.ImageVariant  `json:"avatar,omitempty"`
	Cover             *fieldtypes.ImageVariant  `json:"cover,omitempty"`
	RelationAccess    map[string]RelationAccess `json:"relationAccess,omitempty"`
	RuleStates        map[string]RuleState      `json:"ruleStates,omitempty"`
	Warnings          []FieldError              `json:"warnings,omitempty"`
	ID                string                    `json:"id"`
	Version           int64                     `json:"version"`
	Values            map[string]any            `json:"values"`
}
type Node struct {
	Version int64          `json:"version,omitempty"`
	Object  string         `json:"object"`
	ID      string         `json:"id"`
	Values  map[string]any `json:"values"`
}

// AssignmentResolution confirms the exact tasks affected by a list access
// change. An empty AssigneeID represents an explicit request to unassign.
type AssignmentResolution struct {
	Revision   string
	AssigneeID string
	Rebookings map[string]Rebooking `json:",omitempty"`
}

// Rebooking confirms replacing only the synchronized allocation of a task.
type Rebooking struct {
	Booking   VersionedID `json:"booking"`
	Performer VersionedID `json:"performer"`
}

type Change struct {
	ColumnRules          *ColumnRules          `json:",omitempty"`
	Rebook               *Rebooking            `json:",omitempty"`
	BookingBacklog       bool                  `json:",omitempty"`
	AssignmentResolution *AssignmentResolution `json:",omitempty"`
	ID                   string
	Version              int64
	Values               map[string]any
	Related              []Node
}
type Repository interface {
	ChangeLink(context.Context, access.Principal, string, string, string, Ref, bool, int64) (Row, error)
	List(context.Context, access.Principal, string, ListOptions) ([]Row, error)
	GetWithImages(context.Context, access.Principal, string, string, ImageOptions, ...string) (Row, error)
	Create(context.Context, access.Principal, string, Change) (Row, error)
	Update(context.Context, access.Principal, string, string, Change) (Row, error)
	Delete(context.Context, access.Principal, string, string, int64) error
}

func ValidID(id string) bool { return identity.Valid(id) }
func NewID() string          { return identity.New() }
