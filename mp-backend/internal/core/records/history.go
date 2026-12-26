package records

import (
	"context"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
)

// RecordChange invalidates a projection. Consumers fetch current values through
// the authorized record reader, including after a missed wake-up.
type RecordChange struct {
	EventID int64  `json:"eventId"`
	Object  string `json:"object"`
	ID      string `json:"id"`
	Version int64  `json:"version"`
	Action  string `json:"action"`
}

type HistoryTarget struct {
	Object string `json:"object"`
	ID     string `json:"id"`
	Name   string `json:"name,omitempty"`
}

type RelationChange struct {
	Removed      []HistoryTarget `json:"removed"`
	Added        []HistoryTarget `json:"added"`
	HiddenBefore bool            `json:"hiddenBefore,omitempty"`
	HiddenAfter  bool            `json:"hiddenAfter,omitempty"`
}

type HistoryItem struct {
	RelationChanges map[string]RelationChange `json:"relationChanges,omitempty"`
	RecordChange
	At      time.Time      `json:"at"`
	ActorID string         `json:"actorId,omitempty"`
	Before  map[string]any `json:"before"`
	After   map[string]any `json:"after"`
}

type HistoryQuery struct {
	Before  int64  `json:"before,omitempty"`
	Limit   int    `json:"limit,omitempty"`
	Action  string `json:"action,omitempty"`
	Field   string `json:"field,omitempty"`
	ActorID string `json:"actorId,omitempty"`
}

func (q HistoryQuery) Validate() error {
	if q.Before < 0 || q.Before > MaxSafeInteger || q.Limit < 0 || q.Limit > 100 ||
		q.ActorID != "" && !ValidID(q.ActorID) || q.Field != "" && !metadata.ValidResourceKey(q.Field) {
		return ErrInvalid
	}
	switch q.Action {
	case "", "create", "update", "delete", "restore", "purge":
		return nil
	default:
		return ErrInvalid
	}
}

type HistoryPage struct {
	Items      []HistoryItem `json:"items"`
	NextBefore int64         `json:"nextBefore,omitempty"`
}

// An audit spans objects with different field definitions. Only the
// single-record history route can resolve a field filter unambiguously.
func ValidateAudit(ref Ref, q HistoryQuery) error {
	if ref.Object != "" && !metadata.ValidObjectKey(ref.Object) || ref.ID != "" && !ValidID(ref.ID) ||
		q.Field != "" || q.Action == "purge" {
		return ErrInvalid
	}
	return q.Validate()
}

// Cursor advances over inaccessible events too. Only Items cross the wire.
type ChangePage struct {
	Items  []RecordChange
	Cursor int64
	More   bool
}

type HistoryRepository interface {
	History(context.Context, access.Principal, Ref, HistoryQuery) (HistoryPage, error)
	Audit(context.Context, access.Principal, Ref, HistoryQuery) (HistoryPage, error)
	ChangeHead(context.Context) (int64, error)
	// Changes follows the object's stream when Ref.ID is empty.
	Changes(ctx context.Context, actor access.Principal, ref Ref, after int64, limit int) (ChangePage, error)
	// WatchChanges calls wake once after subscribing and again on each signal.
	// An empty source asks all subscribers to recheck their snapshots.
	WatchChanges(ctx context.Context, wake func(source string)) error
}
