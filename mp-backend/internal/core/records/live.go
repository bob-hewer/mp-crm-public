package records

import (
	"context"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
)

type Presence struct {
	UserID string `json:"userId"`
	Field  string `json:"field,omitempty"`
}

// One socket follows a list, a single card, or just personal changes.
// Any reconnect must refresh its durable state, even when replay is available.
type Subscription struct {
	Object string `json:"object,omitempty"`
	ID     string `json:"id,omitempty"`
	After  *int64 `json:"after,omitempty"`
}

func (s Subscription) Valid() bool {
	if s.Object == "" {
		return s.ID == "" && s.After == nil
	}
	return metadata.ValidObjectKey(s.Object) && (s.ID == "" || ValidID(s.ID)) &&
		(s.After == nil || *s.After >= 0 && *s.After <= MaxSafeInteger)
}

type LiveState struct {
	Cursor   int64
	Changes  []RecordChange
	Resync   bool
	Revision string
	ACL      int64
	Comment  string
	Personal int64
	Peers    []Presence
}

type LiveRepository interface {
	HistoryRepository
	LiveState(context.Context, access.Principal, Subscription, string, []Presence) (LiveState, error)
}
