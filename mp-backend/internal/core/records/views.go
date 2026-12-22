package records

import (
	"context"
	"encoding/json"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/access"
)

const (
	PersonalView     = "personal"
	SharedView       = "shared"
	MaxViewsPerScope = 100
)

type ViewColumn struct {
	Field  string `json:"field"`
	Width  int    `json:"width,omitempty"`
	Hidden bool   `json:"hidden,omitempty"`
	Pinned string `json:"pinned,omitempty"`
}

// The view persists presentation and repeatable query criteria only.
// A live card, draft, cursor, permissions and record data belong to a request.
type ViewSpec struct {
	Name          string          `json:"name"`
	Scope         string          `json:"scope"`
	SmartFilter   bool            `json:"smartFilter,omitempty"`
	ReplaceFilter bool            `json:"replaceFilter,omitempty"`
	Filter        json.RawMessage `json:"filter,omitempty"`
	Sort          []QuerySort     `json:"sort,omitempty"`
	Builtin       string          `json:"builtin,omitempty"`
	TaskBoard     string          `json:"taskBoard,omitempty"`
	Display       json.RawMessage `json:"display,omitempty"`
	Columns       []ViewColumn    `json:"columns,omitempty"`
}

type SavedView struct {
	ViewSpec
	ID       string `json:"id"`
	Version  int64  `json:"version"`
	Editable bool   `json:"editable"`
}

// Preferences are versioned independently so a reader can select a shared
// view as a favorite without editing it or affecting any other reader.
type ViewPreferences struct {
	Version   int64    `json:"version"`
	Favorites []string `json:"favorites"`
	DefaultID string   `json:"defaultId,omitempty"`
}

type ViewList struct {
	Unavailable       []string        `json:"unavailable,omitempty"`
	Items             []SavedView     `json:"items"`
	Preferences       ViewPreferences `json:"preferences"`
	CanCreatePersonal bool            `json:"canCreatePersonal"`
	CanCreateShared   bool            `json:"canCreateShared"`
}

type ViewRepository interface {
	Views(context.Context, access.Principal, string) (ViewList, error)
	CreateView(context.Context, access.Principal, string, ViewSpec) (SavedView, error)
	ReplaceView(context.Context, access.Principal, string, string, int64, ViewSpec) (SavedView, error)
	ShareView(context.Context, access.Principal, string, string, int64, string) error
	DeleteView(context.Context, access.Principal, string, string, int64) error
	SetViewPreferences(context.Context, access.Principal, string, ViewPreferences) (ViewPreferences, error)
}

// Delegation also covers existing filter-only definitions created before
// the browser could distinguish a smart filter from a view tab.
func (v ViewSpec) FilterOnly() bool {
	return v.Builtin == "" && len(v.Filter) > 0 && len(v.Sort) == 0 && len(v.Columns) == 0 && len(v.Display) == 0
}

func (v ViewSpec) Validate() error {
	if v.Builtin != "" && (v.Scope != PersonalView || v.TaskBoard != "" || v.SmartFilter || len(v.Display) != 0 || len(v.Columns) != 0 || len(v.Sort) != 0) {
		return ErrInvalid
	}
	if v.TaskBoard != "" && (len(v.Display) == 0 || v.SmartFilter || len(v.Columns) != 0) {
		return ErrInvalid
	}
	if v.SmartFilter && !v.FilterOnly() || v.ReplaceFilter && !v.SmartFilter {
		return ErrInvalid
	}
	if (v.Scope != PersonalView && v.Scope != SharedView) || !utf8.ValidString(v.Name) ||
		strings.TrimSpace(v.Name) == "" || strings.ContainsRune(v.Name, 0) || utf8.RuneCountInString(v.Name) > 128 ||
		len(v.Sort) > 5 || len(v.Columns) > 1000 || v.Columns != nil && len(v.Columns) == 0 {
		return ErrInvalid
	}
	seen := map[string]bool{}
	for _, c := range v.Columns {
		if c.Field == "" || seen[c.Field] || c.Width != 0 && (c.Width < 40 || c.Width > 4096) ||
			c.Pinned != "" && c.Pinned != "left" && c.Pinned != "right" {
			return ErrInvalid
		}
		seen[c.Field] = true
	}
	return nil
}

func (p ViewPreferences) Validate() error {
	if p.Version < 0 || p.Favorites == nil || len(p.Favorites) > 2*MaxViewsPerScope || p.DefaultID != "" && !ValidID(p.DefaultID) {
		return ErrInvalid
	}
	seen := map[string]bool{}
	for _, id := range p.Favorites {
		if !ValidID(id) || seen[id] {
			return ErrInvalid
		}
		seen[id] = true
	}
	return nil
}
