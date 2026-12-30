package records

import (
	"context"
	"time"

	"mpcrm/internal/core/access"
)

type ObjectCaption struct {
	Label       string `json:"label,omitempty"`
	PluralLabel string `json:"pluralLabel,omitempty"`
}

// Object actions describe the largest set an actor can exercise. A row
// response narrows it to the record's current owner, group and lifecycle.
type ObjectActions struct {
	Translations        map[string]ObjectCaption `json:"translations,omitempty"`
	Object              string                   `json:"object"`
	Label               string                   `json:"label,omitempty"`
	PluralLabel         string                   `json:"pluralLabel,omitempty"`
	Icon                string                   `json:"icon,omitempty"`
	Color               string                   `json:"color,omitempty"`
	OpenCard            string                   `json:"openCard,omitempty"`
	CreateCard          string                   `json:"createCard,omitempty"`
	OpenRelatedCard     string                   `json:"openRelatedCard,omitempty"`
	CreateRelatedCard   string                   `json:"createRelatedCard,omitempty"`
	OpenCalendarCard    string                   `json:"openCalendarCard,omitempty"`
	CreateCalendarCard  string                   `json:"createCalendarCard,omitempty"`
	OpenBoardCard       string                   `json:"openBoardCard,omitempty"`
	CreateBoardCard     string                   `json:"createBoardCard,omitempty"`
	TasksEnabled        bool                     `json:"tasksEnabled,omitempty"`
	BookingEnabled      bool                     `json:"bookingEnabled,omitempty"`
	PersonalListsOnly   bool                     `json:"personalListsOnly,omitempty"`
	Navigation          bool                     `json:"navigation"`
	AllowCreateRelation *bool                    `json:"allowCreateRelation,omitempty"`
	AllowCreateManual   *bool                    `json:"allowCreateManual,omitempty"`
	ServiceOnly         bool                     `json:"serviceOnly,omitempty"`
	Actions             []string                 `json:"actions"`
}
type ObjectCatalog struct {
	Revision string          `json:"revision"`
	Items    []ObjectActions `json:"items"`
}
type VersionedID struct {
	ID      string `json:"id"`
	Version int64  `json:"version"`
}
type RowActions struct {
	VersionedID
	Actions []string `json:"actions"`
}
type Capabilities struct {
	Revision string       `json:"revision"`
	Items    []RowActions `json:"items"`
}

type CapabilityRepository interface {
	ObjectCatalog(context.Context, access.Principal) (ObjectCatalog, error)
	Capabilities(context.Context, access.Principal, string, []string, bool) (Capabilities, error)
}

const SelectionLimit = 100000

type SelectionRequest struct {
	Query   Query
	Trash   bool
	Exclude []string
}
type Selection struct {
	Token     string    `json:"token"`
	Count     int64     `json:"count"`
	ExpiresAt time.Time `json:"expiresAt"`
}
type BatchCommand struct {
	Mode    string         `json:"mode"`
	Action  string         `json:"action"`
	Token   string         `json:"token,omitempty"`
	Items   []VersionedID  `json:"items,omitempty"`
	Values  map[string]any `json:"values,omitempty"`
	Confirm bool           `json:"confirm,omitempty"`
	RunAt   time.Time      `json:"runAt,omitzero"`
}
type BatchResult struct {
	Mode      string `json:"mode"`
	Action    string `json:"action"`
	State     string `json:"state"`
	Total     int64  `json:"total"`
	Processed int64  `json:"processed"`
	JobID     string `json:"jobId,omitempty"`
	Failure   string `json:"failure,omitempty"`
}
type BatchRepository interface {
	SelectRecords(context.Context, access.Principal, string, SelectionRequest) (Selection, error)
	ApplyBatch(context.Context, access.Principal, string, BatchCommand) (BatchResult, error)
	BatchStatus(context.Context, access.Principal, string, string) (BatchResult, error)
}

func (b BatchCommand) Validate() error {
	return b.validate(MaxRequestRecords)
}

// ValidateQueued accepts the former chunked payload size for jobs already
// committed before the request limit changed. Every execution step is still
// bounded by MaxRequestRecords. New commands always pass through Validate.
func (b BatchCommand) ValidateQueued() error {
	if b.Mode != "chunked" {
		return ErrInvalid
	}
	return b.validate(1000)
}

func (b BatchCommand) validate(maxItems int) error {
	if !b.RunAt.IsZero() && (b.Mode != "chunked" || b.Action != "update" || len(b.Items) != 1) {
		return ErrInvalid
	}
	if b.Mode != "atomic" && b.Mode != "chunked" || b.Confirm != (b.Action == "purge") {
		return ErrInvalid
	}
	switch b.Action {
	case "update":
		if len(b.Values) == 0 {
			return ErrInvalid
		}
	case "delete", "archive", "restore", "purge":
		if b.Values != nil {
			return ErrInvalid
		}
	default:
		return ErrInvalid
	}
	if b.Token != "" {
		if !ValidID(b.Token) || b.Items != nil {
			return ErrInvalid
		}
		return nil
	}
	if len(b.Items) == 0 || len(b.Items) > maxItems {
		return ErrInvalid
	}
	seen := make(map[string]bool, len(b.Items))
	for _, r := range b.Items {
		if !ValidID(r.ID) || r.Version < 1 || r.Version > MaxSafeInteger || seen[r.ID] {
			return ErrInvalid
		}
		seen[r.ID] = true
	}
	return nil
}

func (b BatchCommand) Permission() string {
	if b.Action == "purge" {
		return "delete"
	}
	return b.Action
}
func (b BatchCommand) Trash() bool { return b.Action == "purge" || b.Action == "restore" }
