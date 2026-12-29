package presentation

import (
	"slices"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

type Calendar struct {
	From     string   `json:"from"`
	To       string   `json:"to"`
	TimeZone string   `json:"timeZone"`
	Sources  []Source `json:"sources"`
}

type Source struct {
	PreferRoot    bool          `json:"preferRoot,omitempty"`
	MembersOf     *Membership   `json:"membersOf,omitempty"`
	Object        string        `json:"object"`
	StartField    string        `json:"startField"`
	EndField      string        `json:"endField,omitempty"`
	AllDayField   string        `json:"allDayField,omitempty"`
	DurationField string        `json:"durationField,omitempty"`
	TitleField    string        `json:"titleField,omitempty"`
	ColorField    string        `json:"colorField,omitempty"`
	Query         records.Query `json:"query"`
}

type Event struct {
	Source int         `json:"source"`
	AllDay bool        `json:"allDay"`
	Row    records.Row `json:"row"`
}

type Continuation struct {
	NextCursor string `json:"nextCursor,omitempty"`
	Total      *int64 `json:"total,omitempty"`
}

type CalendarPage struct {
	Scope   Scope          `json:"scope"`
	Items   []Event        `json:"items"`
	Sources []Continuation `json:"sources"`
}

func (c Calendar) Location() (*time.Location, error) {
	if len(c.Sources) == 0 || len(c.Sources) > MaxSources || c.TimeZone == "" || len(c.TimeZone) > 96 || c.TimeZone == "Local" || c.From >= c.To {
		return nil, records.ErrInvalid
	}
	loc, err := time.LoadLocation(c.TimeZone)
	_, fromOK := records.QueryScalar("date", c.From)
	_, toOK := records.QueryScalar("date", c.To)
	if err != nil || !fromOK || !toOK {
		return nil, records.ErrInvalid
	}
	total := 0
	for _, s := range c.Sources {
		if s.MembersOf != nil && !s.MembersOf.valid() || s.Query.Limit < 0 || s.Query.Limit > records.MaxRequestRecords || s.Query.CountOnly || s.Query.Sort != nil {
			return nil, records.ErrInvalid
		}
		total += Limit(s.Query.Limit, len(c.Sources))
	}
	if total > records.MaxRequestRecords {
		return nil, records.ErrInvalid
	}
	return loc, nil
}

// A date stays a civil day. Only timed sources need instant boundaries.
// A spring gap can move local midnight into the previous day, while a
// repeated midnight must include both occurrences.
func startOfDay(date string, loc *time.Location) time.Time {
	t, _ := time.ParseInLocation(time.DateOnly, date, loc)
	since, until := t.ZoneBounds()
	if t.Format(time.DateOnly) < date && !until.IsZero() {
		return until
	}
	if !since.IsZero() && since.Add(-time.Nanosecond).Format(time.DateOnly) == date {
		_, before := since.Add(-time.Nanosecond).Zone()
		_, now := t.Zone()
		if before > now {
			return t.Add(time.Duration(now-before) * time.Second)
		}
	}
	return t
}

func (s Source) Kind(cat *metadata.Catalog) (string, error) {
	kind := scalarKind(cat, s.Object, s.StartField)
	if kind != "date" && kind != "datetime" || s.StartField == s.EndField ||
		s.EndField != "" && scalarKind(cat, s.Object, s.EndField) != kind ||
		s.AllDayField != "" && (kind != "datetime" || scalarKind(cat, s.Object, s.AllDayField) != "boolean") ||
		s.DurationField != "" && (kind != "datetime" || scalarKind(cat, s.Object, s.DurationField) != "integer") ||
		s.TitleField != "" && scalarKind(cat, s.Object, s.TitleField) != "text" ||
		s.ColorField != "" && scalarKind(cat, s.Object, s.ColorField) != "text" {
		return "", records.ErrInvalid
	}
	return kind, nil
}

func scalarKind(cat *metadata.Catalog, object, field string) string {
	_, ft, ok := cat.RecordField(object, field)
	if !ok || ft.Collection || ft.Relation != "" || len(ft.Attributes) != 1 || ft.Attributes[0].Suffix != "" {
		return ""
	}
	if ft.Attributes[0].Kind == "result" {
		if calc, ok := cat.Computation(object, field); ok {
			return calc.Program.Result
		}
		return ""
	}
	return ft.Attributes[0].Kind
}

func (c Calendar) Start(loc *time.Location) time.Time {
	return startOfDay(c.From, loc)
}

// A date-only object schedule stores the last occupied day. Other field
// pairs retain the calendar's ordinary exclusive end.
func (s Source) inclusiveDateEnd(cat *metadata.Catalog) bool {
	return cat.ScheduleRole(s.Object, s.StartField) == "start" && cat.ScheduleRole(s.Object, s.EndField) == "end"
}

func (c Calendar) PageQuery(i int, loc *time.Location, allDay bool, cat *metadata.Catalog) (records.Query, error) {
	s := c.Sources[i]
	from, to := c.From, c.To
	if !allDay {
		from = c.Start(loc).UTC().Format(time.RFC3339)
		to = startOfDay(to, loc).UTC().Format(time.RFC3339)
	}
	q := s.Query
	q.Fields = slices.Clone(q.Fields)
	for _, field := range []string{s.StartField, s.EndField, s.TitleField, s.ColorField, s.AllDayField, s.DurationField} {
		if field != "" && !slices.Contains(q.Fields, field) {
			q.Fields = append(q.Fields, field)
		}
	}
	q.Sort = []records.QuerySort{{Field: s.StartField}}
	q.Limit = Limit(q.Limit, len(c.Sources))
	// Intersect half-open intervals. With no end, use the start as a point.
	upper := map[string]any{"field": s.StartField, "op": "lt", "value": to}
	if s.DurationField != "" {
		// The derived end is not a record field. The store applies its
		// lower bound to the authorized selection before counting or paging.
		return narrow(q, upper)
	}
	lower := map[string]any{"field": s.StartField, "op": "gte", "value": from}
	if s.EndField != "" {
		endOp := "gt"
		if allDay && s.inclusiveDateEnd(cat) {
			endOp = "gte"
		}
		lower = map[string]any{"op": "or", "args": []any{
			// A generic record patch can precede this mapping. An empty
			// or inverted interval cannot overlap the requested range.
			map[string]any{"op": "and", "args": []any{
				map[string]any{"field": s.EndField, "op": endOp, "value": from},
				map[string]any{"field": s.EndField, "op": endOp, "value": map[string]any{"field": s.StartField}},
			}},
			map[string]any{"op": "and", "args": []any{map[string]any{"field": s.EndField, "op": "isNull"}, lower}},
		}}
	}
	return narrow(q, upper, lower)
}

// Merge only the requested source pages. Continuations remain independent
// so a crowded source never displaces a quieter one.
func (c Calendar) Merge(loc *time.Location, pages []records.QueryPage, allDay []bool) CalendarPage {
	out := CalendarPage{Items: []Event{}, Sources: make([]Continuation, len(pages))}
	for i, p := range pages {
		out.Sources[i] = Continuation{NextCursor: p.NextCursor, Total: p.Total}
		for _, row := range p.Items {
			flag := c.Sources[i].AllDayField
			visible := row.RuleStates[flag].Visible
			whole := flag != "" && (visible == nil || *visible) && row.Values[flag] == true
			out.Items = append(out.Items, Event{Source: i, AllDay: allDay[i] || whole, Row: row})
		}
	}
	start := func(e Event) time.Time {
		raw, _ := e.Row.Values[c.Sources[e.Source].StartField].(string)
		if allDay[e.Source] {
			return startOfDay(raw, loc)
		}
		t, _ := time.Parse(time.RFC3339Nano, raw)
		return t
	}
	slices.SortStableFunc(out.Items, func(a, b Event) int { return start(a).Compare(start(b)) })
	return out
}
