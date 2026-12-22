package presentation

import (
	"context"
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// A move supplies the new interval or column and optionally an ordinary sort
// field. The pinned record command owns write policies, effects and identity.
type Target struct {
	Object  string `json:"object"`
	ID      string `json:"id"`
	Version int64  `json:"version"`
}

type CalendarMove struct {
	Target
	StartField    string `json:"startField"`
	EndField      string `json:"endField,omitempty"`
	DurationField string `json:"durationField,omitempty"`
	DayZone       string `json:"dayZone,omitempty"`
	Start         string `json:"start"`
	End           string `json:"end,omitempty"`
}

func (m CalendarMove) Change(cat *metadata.Catalog) (records.Change, error) {
	s := Source{Object: m.Object, StartField: m.StartField, EndField: m.EndField, DurationField: m.DurationField}
	kind, err := s.Kind(cat)
	interval := m.EndField != "" || m.DurationField != ""
	if err != nil || (m.End != "") != interval || m.DayZone != "" && m.DurationField == "" {
		return records.Change{}, records.ErrInvalid
	}
	start, ok := records.QueryScalar(kind, m.Start)
	if !ok {
		return records.Change{}, records.ErrInvalid
	}
	values := map[string]any{m.StartField: start}
	if m.End != "" {
		end, ok := records.QueryScalar(kind, m.End)
		if !ok {
			return records.Change{}, records.ErrInvalid
		}
		layout := time.DateOnly
		if kind == "datetime" {
			layout = time.RFC3339Nano
		}
		a, _ := time.Parse(layout, start.(string))
		b, _ := time.Parse(layout, end.(string))
		if !a.Before(b) {
			return records.Change{}, records.ErrInvalid
		}
		if m.EndField != "" {
			if kind == "date" && s.inclusiveDateEnd(cat) {
				end = b.AddDate(0, 0, -1).Format(time.DateOnly)
			}
			values[m.EndField] = end
		}
		if m.DurationField != "" {
			seconds, ok := calendarSeconds(a, b, m.DayZone)
			if !ok {
				return records.Change{}, records.ErrInvalid
			}
			values[m.DurationField] = json.Number(strconv.FormatInt(seconds, 10))
		}
	}
	return records.Change{Version: m.Version, Values: values}, nil
}

// Timed events use elapsed seconds. A whole local day always represents
// 86400 nominal seconds, including days with a clock change.
func calendarSeconds(start, end time.Time, zone string) (int64, bool) {
	if zone == "" {
		return end.Unix() - start.Unix(), start.Nanosecond() == end.Nanosecond()
	}
	if len(zone) > 96 || zone == "Local" {
		return 0, false
	}
	loc, err := time.LoadLocation(zone)
	if err != nil {
		return 0, false
	}
	first, last := start.In(loc).Format(time.DateOnly), end.In(loc).Format(time.DateOnly)
	if first >= last || !start.Equal(startOfDay(first, loc)) || !end.Equal(startOfDay(last, loc)) {
		return 0, false
	}
	from, _ := time.Parse(time.DateOnly, first)
	to, _ := time.Parse(time.DateOnly, last)
	return to.Unix() - from.Unix(), true
}

type BoardMove struct {
	Target
	Position       *BoardPosition     `json:"position,omitempty"`
	Values         map[string]any     `json:"values,omitempty"`
	BookingBacklog bool               `json:"bookingBacklog,omitempty"`
	Rebook         *records.Rebooking `json:"rebook,omitempty"`
	TaskOutcome    string             `json:"taskOutcome,omitempty"`
	GroupBy        string             `json:"groupBy"`
	Value          any                `json:"value"`
	OrderField     string             `json:"orderField,omitempty"`
	Order          any                `json:"order,omitempty"`
}

// A manual move uses an authorized neighbor, never an offset into a page.
// With no neighbor the card goes to the end of the destination column.
type BoardPosition struct {
	BoardVersion  int64          `json:"boardVersion"`
	Before        string         `json:"before,omitempty"`
	After         string         `json:"after,omitempty"`
	ModelRevision string         `json:"modelRevision,omitempty"`
	Values        map[string]any `json:"values,omitempty"`
}

type BoardWriter interface {
	MoveBoard(context.Context, access.Principal, BoardMove) (records.Row, error)
}

func BoardField(cat *metadata.Catalog, object, group string) bool {
	f, _, ok := cat.RecordField(object, group)
	return ok && f.Type == "enum" && metadata.QueryEnabled(f, "filter")
}

func (m BoardMove) Change(cat *metadata.Catalog) (records.Change, error) {
	if !BoardField(cat, m.Object, m.GroupBy) {
		return records.Change{}, records.ErrInvalid
	}
	if p := m.Position; p != nil {
		if m.OrderField != "" || p.BoardVersion < 1 || p.BoardVersion >= records.MaxSafeInteger ||
			p.Before != "" && p.After != "" || p.Before != "" && (!records.ValidID(p.Before) || p.Before == m.ID) ||
			p.After != "" && (!records.ValidID(p.After) || p.After == m.ID) || (p.Values == nil) != (p.ModelRevision == "") {
			return records.Change{}, records.ErrInvalid
		}
	}
	if m.GroupBy == m.OrderField || (m.Order == nil) != (m.OrderField == "") {
		return records.Change{}, records.ErrInvalid
	}
	kind := scalarKind(cat, m.Object, m.GroupBy)
	if kind == "" || kind == "json" {
		return records.Change{}, records.ErrInvalid
	}
	value, ok := records.QueryScalar(kind, m.Value)
	if !ok {
		return records.Change{}, records.ErrInvalid
	}
	values := map[string]any{m.GroupBy: value}
	if m.Values != nil && m.Position != nil && m.Position.ModelRevision != "" {
		return records.Change{}, records.ErrInvalid
	}
	for key, v := range m.Values {
		if key == m.GroupBy || key == m.OrderField || key == "outcome" && m.TaskOutcome != "" {
			return records.Change{}, records.ErrInvalid
		}
		values[key] = v
	}
	if m.TaskOutcome != "" {
		if m.Object != "Task" || m.GroupBy != "status" || value != "completed" || m.Position == nil ||
			m.Position.ModelRevision != "" || strings.TrimSpace(m.TaskOutcome) == "" {
			return records.Change{}, records.ErrInvalid
		}
		values["outcome"] = m.TaskOutcome
	}
	if m.OrderField != "" {
		switch scalarKind(cat, m.Object, m.OrderField) {
		case "integer", "decimal", "text":
		default:
			return records.Change{}, records.ErrInvalid
		}
		values[m.OrderField] = m.Order
	}
	if m.BookingBacklog || m.Rebook != nil {
		if m.Object != "Task" || m.GroupBy != "status" || m.Position == nil || m.Position.ModelRevision != "" ||
			m.Rebook != nil && (m.BookingBacklog || values["assigneeId"] == nil) {
			return records.Change{}, records.ErrInvalid
		}
	}
	return records.Change{Version: m.Version, Values: values, BookingBacklog: m.BookingBacklog, Rebook: m.Rebook}, nil
}
