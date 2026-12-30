package planning

import (
	"context"
	"strings"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
)

type Requirement struct {
	ResourceID string `json:"resourceId"`
	Quantity   int64  `json:"quantity"`
}

type Allocation struct {
	ResourceID      string    `json:"resourceId"`
	ResourceVersion int64     `json:"resourceVersion"`
	Quantity        int64     `json:"quantity"`
	Window          *Interval `json:"window,omitempty"`
}

type Availability struct {
	Interval
	BookingID       string        `json:"bookingId,omitempty"`
	BookingVersion  int64         `json:"bookingVersion,omitempty"`
	Requirements    []Requirement `json:"requirements"`
	DurationSeconds int64         `json:"durationSeconds"`
}

type Page struct {
	Limit  int    `json:"limit,omitempty"`
	Cursor string `json:"cursor,omitempty"`
}

type Calendar struct {
	Interval
	Page
	ResourceIDs []string `json:"resourceIds"`
}

type Backlog struct {
	Page
	SourceObject string `json:"sourceObject,omitempty"`
	ListID       string `json:"listId,omitempty"`
}

type Reservation struct {
	Interval
	ID           string       `json:"id,omitempty"`
	Version      int64        `json:"version,omitempty"`
	Name         string       `json:"name"`
	TaskID       string       `json:"taskId,omitempty"`
	TaskVersion  int64        `json:"taskVersion,omitempty"`
	PerformerID  string       `json:"performerId,omitempty"`
	KeepAssignee bool         `json:"keepAssignee,omitempty"`
	TaskStatus   string       `json:"taskStatus,omitempty"`
	Allocations  []Allocation `json:"allocations"`
}

type Release struct {
	ID          string `json:"id"`
	Version     int64  `json:"version"`
	TaskVersion int64  `json:"taskVersion,omitempty"`
}

type Repository interface {
	Availability(context.Context, access.Principal, Availability) ([]Interval, error)
	ResourceCalendar(context.Context, access.Principal, Calendar) (records.QueryPage, error)
	ResourceBacklog(context.Context, access.Principal, Backlog) (records.QueryPage, error)
	TaskAssignments(context.Context, access.Principal, string) (records.QueryPage, error)
	Reserve(context.Context, access.Principal, Reservation) (records.Row, error)
	Release(context.Context, access.Principal, Release) error
}

func (a Availability) Valid() bool {
	if a.BookingID == "" && a.BookingVersion != 0 || a.BookingID != "" && (!records.ValidID(a.BookingID) || a.BookingVersion < 1) {
		return false
	}
	if !a.Interval.Valid() || a.DurationSeconds < 1 || a.DurationSeconds > int64(a.End.Sub(a.Start)/time.Second) || len(a.Requirements) < 1 || len(a.Requirements) > MaxAllocations {
		return false
	}
	seen := map[string]bool{}
	for _, v := range a.Requirements {
		if !records.ValidID(v.ResourceID) || seen[v.ResourceID] || v.Quantity < 1 || v.Quantity > MaxQuantity {
			return false
		}
		seen[v.ResourceID] = true
	}
	return true
}

func (c Reservation) Valid() bool {
	if !c.Interval.Valid() || strings.TrimSpace(c.Name) == "" || len(c.Allocations) < 1 || len(c.Allocations) > MaxAllocations {
		return false
	}
	if c.ID == "" && c.Version != 0 || c.ID != "" && (!records.ValidID(c.ID) || c.Version < 1) {
		return false
	}
	if c.KeepAssignee && (c.ID == "" || c.TaskID == "" || c.PerformerID != "") {
		return false
	}
	if c.TaskID == "" {
		if c.TaskVersion != 0 || c.PerformerID != "" || c.TaskStatus != "" {
			return false
		}
	} else if !records.ValidID(c.TaskID) || c.TaskVersion < 1 || c.End.Sub(c.Start)%time.Second != 0 ||
		c.TaskStatus != "" && c.TaskStatus != "open" && c.TaskStatus != "in_progress" {
		return false
	}
	seen := map[string]bool{}
	for _, a := range c.Allocations {
		if !records.ValidID(a.ResourceID) || seen[a.ResourceID] || a.ResourceVersion < 1 || a.Quantity < 1 || a.Quantity > MaxQuantity {
			return false
		}
		if a.Window != nil && (!a.Window.Valid() || !a.Window.inside(c.Interval) || a.ResourceID == c.PerformerID && !c.Interval.inside(*a.Window)) {
			return false
		}
		seen[a.ResourceID] = true
	}
	return c.PerformerID == "" || seen[c.PerformerID]
}
