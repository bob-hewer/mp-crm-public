package planning

import (
	"slices"
	"testing"
	"time"
)

func at(s string) time.Time {
	t, err := time.Parse(time.RFC3339, s+":00Z")
	if err != nil {
		panic(err)
	}
	return t
}
func span(a, b string) Interval { return Interval{at(a), at(b)} }

func TestAvailabilityDST(t *testing.T) {
	for _, tc := range []struct {
		day   string
		hours WorkingHours
		want  []Interval
	}{
		{"2026-03-08", WorkingHours{7, 90, 210}, []Interval{span("2026-03-08T06:30", "2026-03-08T07:30")}},
		{"2026-03-08", WorkingHours{7, 130, 165}, nil},
		{"2026-11-01", WorkingHours{7, 75, 105}, []Interval{span("2026-11-01T05:15", "2026-11-01T05:45"), span("2026-11-01T06:15", "2026-11-01T06:45")}},
	} {
		r := Resource{TimeZone: "America/New_York", Capacity: 1, Hours: []WorkingHours{tc.hours}}
		got, err := r.Available(span(tc.day+"T00:00", tc.day+"T23:59"), nil, 1)
		if err != nil || !slices.Equal(got, tc.want) {
			t.Fatalf("%s: %v, %v", tc.day, got, err)
		}
	}
}

func TestAvailabilityPeakAndWIP(t *testing.T) {
	r := Resource{TimeZone: "UTC", Capacity: 3}
	window := span("2026-03-01T09:00", "2026-03-01T14:00")
	slots := []Load{{span("2026-03-01T09:00", "2026-03-01T11:00"), 2}, {span("2026-03-01T11:00", "2026-03-01T13:00"), 2}, {span("2026-03-01T10:00", "2026-03-01T12:00"), 1}}
	want := []Interval{span("2026-03-01T09:00", "2026-03-01T10:00"), span("2026-03-01T12:00", "2026-03-01T14:00")}
	got, err := r.Available(window, slots, 1)
	if err != nil || !slices.Equal(got, want) {
		t.Fatal(got, err)
	}
	r.WIPLimit = 1
	got, err = r.Available(window, slots, 1)
	if err != nil || !slices.Equal(got, []Interval{span("2026-03-01T13:00", "2026-03-01T14:00")}) {
		t.Fatal(got, err)
	}
}
