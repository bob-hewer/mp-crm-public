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

type HistoryItem struct {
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

// Cursor advances over inaccessible events too. Only Items cross the wire.
type ChangePage struct {
	Items  []RecordChange
	Cursor int64
	More   bool
}

type HistoryRepository interface {
	History(context.Context, access.Principal, Ref, HistoryQuery) (HistoryPage, error)
	ChangeHead(context.Context) (int64, error)
	// Changes follows the object's stream when Ref.ID is empty.
	Changes(ctx context.Context, actor access.Principal, ref Ref, after int64, limit int) (ChangePage, error)
	// WatchChanges calls wake once after subscribing and again on each signal.
	WatchChanges(ctx context.Context, wake func()) error
}
