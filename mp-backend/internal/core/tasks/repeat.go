// Package tasks owns task calendar arithmetic independently of its storage.
package tasks

import (
	"errors"
	"slices"
	"time"
)

type Repeat struct {
	Unit, Zone string
	Every, Nth int
	Weekdays   []string
	Until      *time.Time
}

var errRule = errors.New("invalid task recurrence")

// Next retains the original local day and wall clock across occurrences.
// Anchor is the first planned instant, last is the previous occurrence.
// A zero result is the end of the series.
func (r Repeat) Next(anchor, last time.Time) (time.Time, error) {
	if r.Zone == "" || r.Zone == "Local" || anchor.IsZero() || last.Before(anchor) || r.Every < 0 || r.Every > 365 {
		return time.Time{}, errRule
	}
	loc, err := time.LoadLocation(r.Zone)
	if err != nil {
		return time.Time{}, errRule
	}
	every := max(1, r.Every)
	days := map[int]bool{}
	for _, name := range r.Weekdays {
		d := slices.Index([]string{"mon", "tue", "wed", "thu", "fri", "sat", "sun"}, name)
		if d < 0 || days[d] {
			return time.Time{}, errRule
		}
		days[d] = true
	}
	if r.Nth != 0 && (r.Unit != "month" || len(days) != 1 || r.Nth < -1 || r.Nth > 5) || len(days) > 0 && r.Unit != "week" && r.Nth == 0 {
		return time.Time{}, errRule
	}
	wall := func(t time.Time) time.Time {
		v := t.In(loc)
		return time.Date(v.Year(), v.Month(), v.Day(), v.Hour(), v.Minute(), v.Second(), v.Nanosecond(), time.UTC)
	}
	a, b := wall(anchor), wall(last)
	var next time.Time
	switch r.Unit {
	case "day":
		next = time.Date(b.Year(), b.Month(), b.Day()+every, a.Hour(), a.Minute(), a.Second(), a.Nanosecond(), time.UTC)
	case "week":
		if len(days) == 0 {
			days[monday(a)] = true
		}
		start := b.AddDate(0, 0, -monday(b))
		for _, shift := range []int{0, 7 * every} {
			for i := range 7 {
				if !days[i] {
					continue
				}
				candidate := time.Date(start.Year(), start.Month(), start.Day()+shift+i, a.Hour(), a.Minute(), a.Second(), a.Nanosecond(), time.UTC)
				if candidate.After(b) {
					next = candidate
					break
				}
			}
			if !next.IsZero() {
				break
			}
		}
	case "month", "year":
		for n := 1; n <= 4800; n++ {
			y, m := b.Year(), b.Month()+time.Month(every*n)
			if r.Unit == "year" {
				y, m = b.Year()+every, a.Month()
			}
			start := time.Date(y, m, 1, a.Hour(), a.Minute(), a.Second(), a.Nanosecond(), time.UTC)
			if start.Year() > 9999 {
				return time.Time{}, nil
			}
			maxDay := start.AddDate(0, 1, -1).Day()
			day := min(maxDay, a.Day())
			for d := range days {
				if r.Nth == -1 {
					day = maxDay - (monday(start.AddDate(0, 1, -1))-d+7)%7
				} else {
					day = 1 + (d-monday(start)+7)%7 + 7*(r.Nth-1)
				}
			}
			if day > maxDay {
				continue
			}
			next = start.AddDate(0, 0, day-1)
			break
		}
	default:
		return time.Time{}, errRule
	}
	if next.IsZero() || next.Year() > 9999 {
		return time.Time{}, nil
	}
	instant := wallInstant(next, loc)
	if r.Until != nil && instant.After(*r.Until) {
		return time.Time{}, nil
	}
	if !instant.After(last) {
		return time.Time{}, errRule
	}
	return instant, nil
}

func monday(t time.Time) int { return (int(t.Weekday()) + 6) % 7 }

// Interpret a civil time using the offsets on both sides of the day.
// Choose the earlier instant in an overlap. In a gap keep the old offset,
// so 02:30 becomes 03:30 for a one-hour spring transition.
func wallInstant(wall time.Time, loc *time.Location) time.Time {
	var best time.Time
	for _, offset := range []time.Duration{-36 * time.Hour, 0, 36 * time.Hour} {
		_, zone := wall.Add(offset).In(loc).Zone()
		instant := wall.Add(-time.Duration(zone) * time.Second)
		_, actual := instant.In(loc).Zone()
		if actual >= zone && (best.IsZero() || instant.Before(best)) {
			best = instant
		}
	}
	return best
}
