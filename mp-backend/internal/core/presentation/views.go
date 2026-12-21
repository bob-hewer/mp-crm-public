// Package presentation maps the browser's boards, calendars and dashboard
// widgets to record selections and ordinary versioned record commands.
package presentation

import (
	"context"
	"encoding/json"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

type Repository interface {
	Kanban(context.Context, access.Principal, Board) (BoardPage, error)
	Calendar(context.Context, access.Principal, Calendar) (CalendarPage, error)
	Analytics(context.Context, access.Principal, Dataset) (DatasetPage, error)
}

// Scope belongs to a single authenticated reader. Object change streams can
// resume after Cursor without a gap between reading and subscribing.
type Scope struct {
	Revision string   `json:"revision"`
	ACL      int64    `json:"acl"`
	Cursor   int64    `json:"cursor"`
	Objects  []string `json:"objects"`
}

const (
	MaxSources    = 16
	MaxColumns    = 32
	MaxDimensions = 4
	MaxMeasures   = 16
)

type Board struct {
	MembersOf *Membership   `json:"membersOf,omitempty"`
	Manual    bool          `json:"manual,omitempty"`
	Object    string        `json:"object"`
	Query     records.Query `json:"query"`
	GroupBy   string        `json:"groupBy"`
	Columns   []Column      `json:"columns"`
}

type Column struct {
	Value  any    `json:"value"`
	Cursor string `json:"cursor,omitempty"`
}

type BoardPage struct {
	BoardVersion int64               `json:"boardVersion,omitempty"`
	Scope        Scope               `json:"scope"`
	Columns      []records.QueryPage `json:"columns"`
}

// Limit shares a single root budget between independent page streams.
func Limit(n, streams int) int {
	if n == 0 {
		return min(records.DefaultPageSize, records.MaxRequestRecords/streams)
	}
	return n
}

func (b Board) Pages() ([]records.Query, error) {
	if b.MembersOf != nil && !b.MembersOf.valid() || len(b.Columns) == 0 || len(b.Columns) > MaxColumns || b.GroupBy == "" || b.Manual && len(b.Query.Sort) > 0 ||
		b.Query.Fields == nil || b.Query.Cursor != "" || b.Query.CountOnly ||
		b.Query.Limit < 0 || b.Query.Limit > records.MaxRequestRecords/len(b.Columns) {
		return nil, records.ErrInvalid
	}
	out := make([]records.Query, len(b.Columns))
	seen := map[string]bool{}
	for i, col := range b.Columns {
		if _, text := col.Value.(string); col.Value != nil && !text {
			return nil, records.ErrInvalid
		}
		q, err := drilldown(b.Query, []string{b.GroupBy}, []any{col.Value})
		if err != nil || seen[string(q.Filter)] {
			return nil, records.ErrInvalid
		}
		seen[string(q.Filter)] = true
		q.Limit = Limit(q.Limit, len(b.Columns))
		q.Cursor = col.Cursor
		q.IncludeTotal = true
		out[i] = q
	}
	return out, nil
}

type Dataset struct {
	RecordID       string          `json:"recordId,omitempty"`
	PipelineMetric *PipelineMetric `json:"pipelineMetric,omitempty"`
	Object         string          `json:"object"`
	Kind           string          `json:"kind"`
	Query          records.Query   `json:"query"`
	MembersOf      *Membership     `json:"membersOf,omitempty"`
	GroupBy        []string        `json:"groupBy,omitempty"`
	Measures       []Measure       `json:"measures,omitempty"`
	Before         int64           `json:"before,omitempty"`
}

// Membership identifies a saved card and a plural relation on it. Each
// presentation selects one target type even for a polymorphic relation.
type Membership struct {
	Target
	Field string `json:"field"`
}

func (m Membership) valid() bool {
	return metadata.ValidObjectKey(m.Object) && records.ValidID(m.ID) && m.Version > 0 &&
		m.Version <= records.MaxSafeInteger && m.Field != ""
}

type Measure struct {
	Op    string `json:"op"`
	Field string `json:"field,omitempty"`
}

func (m Measure) Valid() bool {
	switch m.Op {
	case "count":
		return true
	case "sum", "avg", "min", "max":
		return m.Field != ""
	}
	return false
}

type DatasetPage struct {
	HistoryAvailable *bool              `json:"historyAvailable,omitempty"`
	HistoryComplete  *bool              `json:"historyComplete,omitempty"`
	Scope            Scope              `json:"scope"`
	Records          *records.QueryPage `json:"records,omitempty"`
	Activity         *ActivityPage      `json:"activity,omitempty"`
	Groups           []Group            `json:"groups,omitzero"`
}

type Activity struct {
	records.RecordChange
	At time.Time `json:"at"`
}

type ActivityPage struct {
	Items      []Activity `json:"items"`
	NextBefore int64      `json:"nextBefore,omitempty"`
}

type Group struct {
	Keys      []any          `json:"keys"`
	Values    []any          `json:"values"`
	Drilldown *records.Query `json:"drilldown,omitempty"`
}

func (d Dataset) Validate() error {
	q := d.Query
	if d.RecordID != "" && (!records.ValidID(d.RecordID) || d.MembersOf != nil) {
		return records.ErrInvalid
	}
	if d.Before != 0 && d.Kind != "activity" || q.RelatedFields != nil && d.Kind != "records" ||
		q.CountOnly || q.CandidateField != "" || q.Source != nil {
		return records.ErrInvalid
	}
	if m := d.MembersOf; m != nil && (d.Kind != "metric" && d.Kind != "chart" && d.Kind != "records" || !m.valid()) {
		return records.ErrInvalid
	}
	if m := d.PipelineMetric; m != nil {
		if d.Kind != "metric" && d.Kind != "chart" || d.GroupBy != nil || d.Measures != nil || d.MembersOf != nil ||
			q.Limit != 0 || q.Cursor != "" || q.IncludeTotal || q.Sort != nil || q.Fields != nil || !m.Valid() {
			return records.ErrInvalid
		}
		return nil
	}
	switch d.Kind {
	case "records":
		if q.Fields == nil || d.GroupBy != nil || d.Measures != nil {
			return records.ErrInvalid
		}
		return nil
	case "activity":
		if d.Before < 0 || d.Before > records.MaxSafeInteger || q.Cursor != "" || q.IncludeTotal ||
			q.Sort != nil || q.Fields != nil || d.GroupBy != nil || d.Measures != nil {
			return records.ErrInvalid
		}
		return nil
	case "metric", "chart":
		if q.Limit != 0 || q.Cursor != "" || q.IncludeTotal || q.Sort != nil || q.Fields != nil ||
			(d.Kind == "chart") != (len(d.GroupBy) > 0) || len(d.GroupBy) > MaxDimensions ||
			len(d.Measures) == 0 || len(d.Measures) > MaxMeasures {
			return records.ErrInvalid
		}
	default:
		return records.ErrInvalid
	}
	seen := map[string]bool{}
	for _, field := range d.GroupBy {
		if field == "" || seen[field] {
			return records.ErrInvalid
		}
		seen[field] = true
	}
	for _, m := range d.Measures {
		if !m.Valid() {
			return records.ErrInvalid
		}
	}
	return nil
}

func (d Dataset) Drilldown(keys []any) (*records.Query, error) {
	// A table query cannot carry the enclosing card restriction.
	if d.MembersOf != nil || d.RecordID != "" {
		return nil, nil
	}
	q := d.Query
	// A caller opens the group in its own table and chooses columns there.
	q.Fields = []string{}
	result, err := drilldown(q, d.GroupBy, keys)
	if err != nil {
		return nil, err
	}
	return &result, nil
}

func drilldown(q records.Query, fields []string, values []any) (records.Query, error) {
	if len(fields) != len(values) {
		return records.Query{}, records.ErrInvalid
	}
	var filters []any
	for i, field := range fields {
		term := map[string]any{"field": field}
		switch value := values[i].(type) {
		case nil:
			term["op"] = "isNull"
		case string, bool, json.Number, int64:
			term["op"], term["value"] = "eq", value
		default:
			return records.Query{}, records.ErrInvalid
		}
		filters = append(filters, term)
	}
	return narrow(q, filters...)
}

func narrow(q records.Query, terms ...any) (records.Query, error) {
	if len(terms) == 0 {
		return q, nil
	}
	if len(q.Filter) > 0 && q.FilterText != "" {
		return records.Query{}, records.ErrInvalid
	}
	if q.FilterText != "" {
		raw, err := expressions.FilterJSON(q.FilterText)
		if err != nil {
			return records.Query{}, err
		}
		q.Filter = raw
		q.FilterText = ""
	}
	if len(q.Filter) > 0 {
		terms = append(terms, q.Filter)
	}
	var err error
	q.Filter, err = json.Marshal(map[string]any{"op": "and", "args": terms})
	if err != nil {
		return records.Query{}, records.ErrInvalid
	}
	// Never return a drilldown that will silently lose a criterion or fail
	// the table's depth, literal or size limits.
	if _, err = expressions.Parse(q.Filter, ""); err != nil {
		return records.Query{}, err
	}
	return q, nil
}
