package workflows

import (
	"testing"
	"time"
)

func TestWorkflowTimeTriggers(t *testing.T) {
	timer := Trigger{DateField: "due", Zone: "Europe/Moscow", OffsetSeconds: -3600}
	for input, want := range map[string]string{
		"2030-01-03":                "2030-01-02T20:00:00Z",
		"2030-01-03T11:00:00+02:00": "2030-01-03T08:00:00Z",
	} {
		if got, err := timer.Due(input); err != nil || got.Format(time.RFC3339) != want {
			t.Errorf("%s: %v %v", input, got, err)
		}
	}
	repeat := Trigger{StartAt: "2030-01-03T12:00:00.500+03:00", IntervalSeconds: 120}
	start, err := repeat.Next(time.Date(2029, 1, 1, 0, 0, 0, 0, time.UTC))
	if err != nil || start.Format(time.RFC3339Nano) != "2030-01-03T09:00:00.5Z" {
		t.Fatal(start, err)
	}
	for delta, want := range map[time.Duration]time.Duration{
		0: 2 * time.Minute, 2*time.Minute - time.Millisecond: 2 * time.Minute, 5 * time.Minute: 6 * time.Minute,
	} {
		if got, err := repeat.Next(start.Add(delta)); err != nil || got.Sub(start) != want {
			t.Errorf("%v: %v %v", delta, got, err)
		}
	}
}
