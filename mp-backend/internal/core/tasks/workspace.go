package tasks

import (
	"context"
	"math"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

type Query struct {
	Scope        string `json:"scope"`
	Object       string `json:"object,omitempty"`
	ID           string `json:"id,omitempty"`
	Limit        int    `json:"limit,omitempty"`
	Offset       int    `json:"offset,omitempty"`
	IncludeTotal bool   `json:"includeTotal,omitempty"`
}

func (q Query) Valid() bool {
	if q.Offset < 0 || q.Offset > math.MaxInt32 || q.Limit < 0 || q.Limit > records.MaxRequestRecords {
		return false
	}
	switch q.Scope {
	case "inbox", "all", "digest":
		return q.ID == "" && q.Object == ""
	case "list", "children", "board":
		return records.ValidID(q.ID) && q.Object == ""
	case "crm":
		return q.ID == "" && metadata.ValidObjectKey(q.Object)
	case "context":
		return records.ValidID(q.ID) && metadata.ValidObjectKey(q.Object)
	}
	return false
}

type Edit struct {
	ID      string         `json:"id"`
	Version int64          `json:"version"`
	Values  map[string]any `json:"values"`
}

func ValidEdits(edits []Edit) bool {
	if len(edits) < 1 || len(edits) > records.MaxRequestRecords {
		return false
	}
	seen := map[string]bool{}
	for _, edit := range edits {
		if !records.ValidID(edit.ID) || edit.Version < 1 || edit.Version > records.MaxSafeInteger || seen[edit.ID] || len(edit.Values) == 0 {
			return false
		}
		seen[edit.ID] = true
	}
	return true
}

type Page struct {
	Items      []records.Row `json:"items"`
	Unseen     []string      `json:"unseen,omitempty"`
	NextOffset *int          `json:"nextOffset,omitempty"`
	Total      *int64        `json:"total,omitempty"`
}

type Repository interface {
	TaskWorkspace(context.Context, access.Principal, Query) (Page, error)
	TaskPlan(context.Context, access.Principal, []Edit, bool) (Page, error)
	TaskSeen(context.Context, access.Principal, string, int64) error
	TaskContext(context.Context, access.Principal, string, int64, records.Ref, bool) error
	TaskContexts(context.Context, access.Principal, string, int) (ContextPage, error)
}

type Context struct {
	Object    string `json:"object"`
	ID        string `json:"id"`
	Title     string `json:"title,omitempty"`
	Removable bool   `json:"removable,omitempty"`
}

type ContextPage struct {
	Items      []Context         `json:"items"`
	NextOffset *int              `json:"nextOffset,omitempty"`
	CanAttach  bool              `json:"canAttach,omitempty"`
	Templates  map[string]string `json:"templates,omitempty"`
}
