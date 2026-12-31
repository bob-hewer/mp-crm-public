package planning

import (
	"fmt"
	"slices"
	"time"

	"mpcrm/internal/core/records"
)

func (i Interval) inside(j Interval) bool { return !i.Start.Before(j.Start) && !i.End.After(j.End) }

func (i Interval) clip(j Interval) Interval {
	if i.Start.Before(j.Start) {
		i.Start = j.Start
	}
	if i.End.After(j.End) {
		i.End = j.End
	}
	return i
}

func addRange(out []Interval, v Interval) []Interval {
	if !v.Start.Before(v.End) {
		return out
	}
	n := len(out)
	if n == 0 || out[n-1].End.Before(v.Start) {
		return append(out, v)
	}
	if out[n-1].End.Before(v.End) {
		out[n-1].End = v.End
	}
	return out
}

// Intersect on the UTC timeline. A missing wall minute contributes nothing.
// A repeated wall minute contributes each of its actual occurrences.
func (r Resource) working(period Interval, loc *time.Location) []Interval {
	period = Interval{period.Start.UTC(), period.End.UTC()}
	if len(r.Hours) == 0 {
		return []Interval{period}
	}
	var spans []Interval
	for start := period.Start; start.Before(period.End); {
		local := start.In(loc)
		_, offset := local.Zone()
		_, until := local.ZoneBounds()
		if until.IsZero() || until.After(period.End) {
			until = period.End
		}
		// Some POSIX timezone continuations end at the last day of a leap year.
		if !until.After(start) {
			until = start.Add(24 * time.Hour)
			if until.After(period.End) {
				until = period.End
			}
		}
		segment := Interval{start, until.UTC()}
		day := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, time.UTC).Add(-time.Duration(offset) * time.Second)
		weekday := int(local.Weekday()+6)%7 + 1
		for ; day.Before(until); day = day.Add(24 * time.Hour) {
			for _, h := range r.Hours {
				if h.Weekday != weekday {
					continue
				}
				v := Interval{day.Add(time.Duration(h.StartMinute) * time.Minute), day.Add(time.Duration(h.EndMinute) * time.Minute)}.clip(segment)
				if v.Start.Before(v.End) {
					spans = append(spans, v)
				}
			}
			weekday = weekday%7 + 1
		}
		start = until.UTC()
	}
	slices.SortFunc(spans, func(a, b Interval) int { return a.Start.Compare(b.Start) })
	out := spans[:0]
	for _, v := range spans {
		out = addRange(out, v)
	}
	return out
}

// Intersect combines ordered disjoint availability ranges for multiple resources.
func Intersect(a, b []Interval) []Interval {
	var out []Interval
	for len(a) > 0 && len(b) > 0 {
		out = addRange(out, a[0].clip(b[0]))
		if a[0].End.Before(b[0].End) {
			a = a[1:]
		} else {
			b = b[1:]
		}
	}
	return out
}

type event struct {
	at              time.Time
	quantity, count int64
}

func events(loads []Load, window *Interval) []event {
	out := make([]event, 0, 2*len(loads))
	for _, v := range loads {
		if window != nil {
			v.Interval = v.clip(*window)
		}
		if v.Start.Before(v.End) {
			out = append(out, event{v.Start, v.Quantity, 1}, event{v.End, -v.Quantity, -1})
		}
	}
	slices.SortFunc(out, func(a, b event) int {
		if c := a.at.Compare(b.at); c != 0 {
			return c
		}
		// Releases precede starts at the same instant.
		return int(a.count - b.count)
	})
	return out
}

func (r Resource) fits(quantity, count int64) bool {
	return quantity <= r.Capacity && (r.WIPLimit == 0 || count <= r.WIPLimit)
}

var ErrOutsideHours = fmt.Errorf("outside working hours: %w", records.ErrConflict)
var ErrBusy = fmt.Errorf("insufficient resource capacity: %w", records.ErrConflict)

// Check validates the final occupancy set, including rows hidden by ACLs.
func (r Resource) Check(loads []Load) error {
	loc, err := r.Location()
	if err != nil {
		return err
	}
	for _, v := range loads {
		if !v.Valid() || v.Quantity < 1 || v.Quantity > MaxQuantity {
			return records.ErrInvalid
		}
		open := r.working(v.Interval, loc)
		if len(open) != 1 || !v.inside(open[0]) {
			return ErrOutsideHours
		}
	}
	var used, count int64
	for _, e := range events(loads, nil) {
		used += e.quantity
		count += e.count
		if !r.fits(used, count) {
			return ErrBusy
		}
	}
	return nil
}

// Available returns maximal spans for one additional demand, including its
// unit count and the extra concurrent reservation against the WIP limit.
func (r Resource) Available(period Interval, existing []Load, quantity int64) ([]Interval, error) {
	loc, err := r.Location()
	if err != nil || !period.Valid() || quantity < 1 || quantity > MaxQuantity {
		return nil, records.ErrInvalid
	}
	var free []Interval
	used, count := quantity, int64(1)
	last := period.Start
	for _, e := range events(existing, &period) {
		if r.fits(used, count) {
			free = addRange(free, Interval{last, e.at})
		}
		used += e.quantity
		count += e.count
		last = e.at
	}
	if r.fits(used, count) {
		free = addRange(free, Interval{last, period.End})
	}
	return Intersect(r.working(period, loc), free), nil
}
