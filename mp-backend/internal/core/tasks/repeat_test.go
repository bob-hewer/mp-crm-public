package tasks

import (
	"testing"
	"time"
)

func TestNextOccurrenceRespectsAnchorZoneAndEnd(t *testing.T) {
	for _, tc := range []struct {
		rule               Repeat
		anchor, last, want string
	}{
		{Repeat{Unit: "month", Zone: "UTC"}, "2025-01-31T12:00:00Z", "2025-01-31T12:00:00Z", "2025-02-28T12:00:00Z"},
		{Repeat{Unit: "month", Zone: "UTC"}, "2025-01-31T12:00:00Z", "2025-02-28T12:00:00Z", "2025-03-31T12:00:00Z"},
		{Repeat{Unit: "year", Zone: "UTC"}, "2024-02-29T12:00:00Z", "2024-02-29T12:00:00Z", "2025-02-28T12:00:00Z"},
		{Repeat{Unit: "day", Zone: "Europe/Berlin"}, "2025-03-29T01:30:00Z", "2025-03-29T01:30:00Z", "2025-03-30T01:30:00Z"},
		{Repeat{Unit: "day", Zone: "Europe/Berlin"}, "2025-10-25T00:30:00Z", "2025-10-25T00:30:00Z", "2025-10-26T00:30:00Z"},
		{Repeat{Unit: "month", Zone: "UTC", Nth: -1, Weekdays: []string{"fri"}}, "2025-01-31T12:00:00Z", "2025-01-31T12:00:00Z", "2025-02-28T12:00:00Z"},
		{Repeat{Unit: "week", Zone: "UTC", Every: 2, Weekdays: []string{"mon", "wed"}}, "2025-01-06T12:00:00Z", "2025-01-08T12:00:00Z", "2025-01-20T12:00:00Z"},
	} {
		anchor, _ := time.Parse(time.RFC3339, tc.anchor)
		last, _ := time.Parse(time.RFC3339, tc.last)
		next, err := tc.rule.Next(anchor, last)
		if err != nil || next.UTC().Format(time.RFC3339) != tc.want {
			t.Fatal(tc, next, err)
		}
		earlier := next.Add(-time.Second)
		tc.rule.Until = &earlier
		if next, err := tc.rule.Next(anchor, last); err != nil || !next.IsZero() {
			t.Fatal(next, err)
		}
	}
}
