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

// LiveWindow is server-only state from one authorized list snapshot.
// Keep bounded seek positions, never the projected rows or SQL arguments.
type LiveWindow struct {
	Selection          [32]byte
	Total              int64
	Start, Middle, End LiveAnchor
}

type LiveAnchor struct {
	Offset int
	ID     string
	Values []*string
}

// One socket follows a list, a single card, or just personal changes.
// Any reconnect must refresh its durable state, even when replay is available.
type Subscription struct {
	Object string `json:"object,omitempty"`
	ID     string `json:"id,omitempty"`
	After  *int64 `json:"after,omitempty"`
	// The browser adapter decodes Query with the ordinary HTTP query codec.
	// Sources are held by the server only, never provided by the subscriber.
	Query   *Query      `json:"-"`
	Sources []string    `json:"-"`
	Window  *LiveWindow `json:"-"`
	// A live window may change columns while keeping its current anchor.
	CursorProjection *Query `json:"-"`
	Refresh          bool   `json:"-"`
}

func (s Subscription) Valid() bool {
	if s.Object == "" {
		return s.ID == "" && s.After == nil && s.Query == nil
	}
	if q := s.Query; q != nil {
		if q.LiveList && (s.ID != "" || q.LiveOffset != 0 || q.Cursor != "") {
			return false
		}
		if q.LiveOffset < 0 || q.LiveOffset > 1<<31-1 || q.LiveOffset != 0 && (s.ID != "" || q.Cursor != "") {
			return false
		}
		if q.Fields == nil || q.CandidateField != "" || q.Source != nil || q.CountOnly ||
			q.Limit < 0 || q.Limit > MaxRequestRecords || len(q.Fields) > 1000 || len(q.Sort) > 5 {
			return false
		}
		if s.ID != "" && (len(q.Filter) != 0 || q.FilterText != "" || q.Search != "" || q.Cursor != "" ||
			len(q.Sort) != 0 || q.IncludeTotal || q.Limit > 1) {
			return false
		}
	}
	return metadata.ValidObjectKey(s.Object) && (s.ID == "" || ValidID(s.ID)) &&
		(s.After == nil || *s.After >= 0 && *s.After <= MaxSafeInteger)
}

// SettingsSource cannot collide with a catalog object key. It only wakes
// personal subscriptions, never every open table for a menu preference.
const SettingsSource = "@settings"

// LiveSettings is compared on the server. No document, owner, or revision
// number of another account is broadcast.
type LiveSettings struct {
	Theme, Workspace, Views [2]int64
	Layout, Tags, Profile   int64
	TaskLists               int64
	Tasks                   [3]int64 // Record journal, shared CRM links and the subscriber's read receipts.
}

type LiveState struct {
	Settings  LiveSettings
	Window    *LiveWindow `json:"-"`
	Cursor    int64
	Changes   []RecordChange
	Relations []string
	Page      *QueryPage
	UsesClock bool
	Sources   []string
	Resync    bool
	Revision  string
	ACL       int64
	Comment   string
	Personal  int64
	Peers     []Presence
}

type LiveRepository interface {
	HistoryRepository
	LiveState(context.Context, access.Principal, Subscription, string, []Presence) (LiveState, error)
}
