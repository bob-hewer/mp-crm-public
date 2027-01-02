package tasks

import (
	"context"
	"encoding/json"
	"math"
	"slices"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
)

type Query struct {
	Filter        json.RawMessage       `json:"filter,omitempty"`
	Sort          []records.QuerySort   `json:"sort,omitempty"`
	Search        string                `json:"search,omitempty"`
	Fields        []string              `json:"fields,omitempty"`
	RelatedFields []string              `json:"relatedFields,omitempty"`
	IncludeAvatar *bool                 `json:"includeAvatar,omitempty"`
	IncludeCover  bool                  `json:"includeCover,omitempty"`
	Scope         string                `json:"scope"`
	Object        string                `json:"object,omitempty"`
	ID            string                `json:"id,omitempty"`
	BoardID       string                `json:"boardId,omitempty"`
	GroupBy       string                `json:"groupBy,omitempty"`
	Measure       *presentation.Measure `json:"measure,omitempty"`
	Column        string                `json:"column,omitempty"`
	TimeZone      string                `json:"timeZone,omitempty"`
	WeekStart     string                `json:"weekStart,omitempty"`
	ExcludeRoots  bool                  `json:"excludeRoots,omitempty"`
	DeadlineWeek  bool                  `json:"deadlineWeek,omitempty"`
	From          string                `json:"from,omitempty"`
	To            string                `json:"to,omitempty"`
	Limit         int                   `json:"limit,omitempty"`
	Offset        int                   `json:"offset,omitempty"`
	TreeSections  bool                  `json:"treeSections,omitempty"`
	IncludeTotal  bool                  `json:"includeTotal,omitempty"`
}

func (q Query) Valid() bool {
	if q.TreeSections && (q.GroupBy != "" || !slices.Contains(q.Fields, "status") || !slices.Contains(q.Fields, "parentTask")) {
		return false
	}
	if q.ExcludeRoots {
		if q.Scope != "crm" {
			return false
		}
		if q.From == "" {
			// The side backlog is the untimed counterpart of a CRM calendar window.
			var filter map[string]string
			if json.Unmarshal(q.Filter, &filter) != nil || len(filter) != 2 || filter["field"] != "start" || filter["op"] != "isNull" {
				return false
			}
		}
	}
	if q.Offset < 0 || q.Offset > math.MaxInt32 || q.Limit < 0 || q.Limit > records.MaxRequestRecords ||
		len(q.Fields) > 1000 || !records.ValidRelatedFields(q.RelatedFields) {
		return false
	}
	if q.GroupBy == "" && q.Column != "" || q.GroupBy != "" && (!metadata.ValidResourceKey(q.GroupBy) ||
		q.Column == "" && q.Offset != 0 || len(q.Column) > 256) {
		return false
	}
	if q.Sort != nil && (len(q.Sort) > 5 || q.BoardID == "" || q.GroupBy == "") {
		return false
	}
	if m := q.Measure; m != nil && (q.GroupBy == "" || m.Field == "" || !m.Valid()) {
		return false
	}
	if q.BoardID != "" && (q.Scope == "board" || q.BoardID != "none" && !records.ValidID(q.BoardID)) {
		return false
	}
	if _, _, err := q.Window(time.Time{}); err != nil {
		return false
	}
	if q.DeadlineWeek {
		if _, _, err := q.DeadlineWindow(time.Time{}); err != nil {
			return false
		}
	}
	switch q.Scope {
	case "inbox", "all", "digest", "mine", "unassigned", "today", "week", "overdue":
		return q.ID == "" && q.Object == ""
	case "list", "children", "openChildren", "openPredecessors", "subtree", "board":
		return records.ValidID(q.ID) && q.Object == ""
	case "crm":
		return q.ID == "" && metadata.ValidObjectKey(q.Object)
	case "context", "card", "root":
		return records.ValidID(q.ID) && metadata.ValidObjectKey(q.Object)
	}
	return false
}

// DeadlineWindow uses the same local week as the built-in week scope.
// The original scope (including today's one-day window) still applies.
func (q Query) DeadlineWindow(now time.Time) (time.Time, time.Time, error) {
	return Query{Scope: "week", WeekStart: q.WeekStart, TimeZone: q.TimeZone}.Window(now)
}

func (q Query) Location() (*time.Location, error) {
	if q.TimeZone == "Local" || len(q.TimeZone) > 128 {
		return nil, records.ErrInvalid
	}
	zone, err := time.LoadLocation(q.TimeZone)
	if err != nil {
		return nil, records.ErrInvalid
	}
	return zone, nil
}

// Window returns the half-open schedule range. Civil days follow the caller's
// time zone, including weeks with a daylight-saving transition.
func (q Query) Window(now time.Time) (time.Time, time.Time, error) {
	var zero time.Time
	if q.Scope != "today" && q.Scope != "week" {
		if !q.DeadlineWeek && q.GroupBy == "start" && q.TimeZone != "" {
			if _, err := q.Location(); err != nil {
				return zero, zero, err
			}
		}
		if !q.DeadlineWeek && (q.TimeZone != "" && q.GroupBy != "start" || q.WeekStart != "") {
			return zero, zero, records.ErrInvalid
		}
		if q.From == "" && q.To == "" {
			return zero, zero, nil
		}
		from, err := time.Parse(time.RFC3339, q.From)
		to, endErr := time.Parse(time.RFC3339, q.To)
		if err != nil || endErr != nil || !from.Before(to) {
			return zero, zero, records.ErrInvalid
		}
		return from, to, nil
	}
	if q.From != "" || q.To != "" || q.Scope == "today" && !q.DeadlineWeek && q.WeekStart != "" {
		return zero, zero, records.ErrInvalid
	}
	zone, err := q.Location()
	if err != nil {
		return zero, zero, err
	}
	local := now.In(zone)
	days, offset := 1, 0
	if q.Scope == "week" {
		days = 7
		switch q.WeekStart {
		case "", "monday":
			offset = (int(local.Weekday()) + 6) % 7
		case "sunday":
			offset = int(local.Weekday())
		case "today":
		default:
			return zero, zero, records.ErrInvalid
		}
	}
	year, month, day := local.Date()
	start := time.Date(year, month, day-offset, 0, 0, 0, 0, zone)
	return start, time.Date(year, month, day-offset+days, 0, 0, 0, 0, zone), nil
}

type Edit struct {
	Rebook         *records.Rebooking `json:"rebook,omitempty"`
	BookingBacklog bool               `json:"bookingBacklog,omitempty"`
	ID             string             `json:"id"`
	Version        int64              `json:"version"`
	Values         map[string]any     `json:"values"`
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

type Column struct {
	Occupied   bool   `json:"occupied,omitempty"`
	Label      string `json:"label,omitempty"`
	ID         string `json:"id"`
	Total      int    `json:"total"`
	Aggregate  any    `json:"aggregate,omitempty"`
	NextOffset *int   `json:"nextOffset,omitempty"`
	Revision   string `json:"revision"`
}

type Page struct {
	ACL          int64           `json:"acl,omitempty"`
	Columns      []Column        `json:"columns,omitempty"`
	Items        []records.Row   `json:"items"`
	TreeSections map[string]bool `json:"treeSections,omitempty"`
	Unseen       []string        `json:"unseen,omitempty"`
	NextOffset   *int            `json:"nextOffset,omitempty"`
	Total        *int64          `json:"total,omitempty"`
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
	Multiple   bool              `json:"multiple,omitempty"`
	Items      []Context         `json:"items"`
	NextOffset *int              `json:"nextOffset,omitempty"`
	CanAttach  bool              `json:"canAttach,omitempty"`
	Scope      string            `json:"scope,omitempty"`
	Templates  map[string]string `json:"templates,omitempty"`
}
