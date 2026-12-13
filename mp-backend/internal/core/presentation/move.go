package presentation

import (
	"time"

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
	StartField string `json:"startField"`
	EndField   string `json:"endField,omitempty"`
	Start      string `json:"start"`
	End        string `json:"end,omitempty"`
}

func (m CalendarMove) Change(cat *metadata.Catalog) (records.Change, error) {
	s := Source{Object: m.Object, StartField: m.StartField, EndField: m.EndField}
	kind, err := s.Kind(cat)
	if err != nil || (m.End == "") != (m.EndField == "") {
		return records.Change{}, records.ErrInvalid
	}
	start, ok := records.QueryScalar(kind, m.Start)
	if !ok {
		return records.Change{}, records.ErrInvalid
	}
	values := map[string]any{m.StartField: start}
	if m.EndField != "" {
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
		values[m.EndField] = end
	}
	return records.Change{Version: m.Version, Values: values}, nil
}

type BoardMove struct {
	Target
	GroupBy    string `json:"groupBy"`
	Value      any    `json:"value"`
	OrderField string `json:"orderField,omitempty"`
	Order      any    `json:"order,omitempty"`
}

func (m BoardMove) Change(cat *metadata.Catalog) (records.Change, error) {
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
	if m.OrderField != "" {
		switch scalarKind(cat, m.Object, m.OrderField) {
		case "integer", "decimal", "text":
		default:
			return records.Change{}, records.ErrInvalid
		}
		values[m.OrderField] = m.Order
	}
	return records.Change{Version: m.Version, Values: values}, nil
}
