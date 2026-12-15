// Package planning defines the resource calendar and reservation contracts.
package planning

import (
	"time"

	"mpcrm/internal/core/records"
)

const (
	MaxQuantity    = 1000000
	MaxAllocations = 100
	MaxRange       = 366 * 24 * time.Hour
)

type Interval struct {
	Start time.Time `json:"start"`
	End   time.Time `json:"end"`
}

func (i Interval) Valid() bool {
	return i.Start.Year() > 0 && i.End.Year() <= 9999 && i.Start.Nanosecond()%1000 == 0 && i.End.Nanosecond()%1000 == 0 && i.Start.Before(i.End) && i.End.Sub(i.Start) <= MaxRange
}

type WorkingHours struct {
	Weekday, StartMinute, EndMinute int
}
type Resource struct {
	Capacity, WIPLimit int64
	TimeZone           string
	Hours              []WorkingHours
}
type Load struct {
	Interval
	Quantity int64
}

func (r Resource) Location() (*time.Location, error) {
	if r.TimeZone == "" || r.TimeZone == "Local" || len(r.TimeZone) > 96 || r.Capacity < 1 || r.Capacity > MaxQuantity || r.WIPLimit < 0 || r.WIPLimit > MaxQuantity {
		return nil, records.ErrInvalid
	}
	loc, err := time.LoadLocation(r.TimeZone)
	if err != nil {
		return nil, records.ErrInvalid
	}
	for _, h := range r.Hours {
		if h.Weekday < 1 || h.Weekday > 7 || h.StartMinute < 0 || h.StartMinute >= h.EndMinute || h.EndMinute > 1440 {
			return nil, records.ErrInvalid
		}
	}
	return loc, nil
}
