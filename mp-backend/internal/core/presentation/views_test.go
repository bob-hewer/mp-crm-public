package presentation

import (
	"errors"
	"testing"
	"time"

	"mpcrm/internal/core/records"
)

func TestCalendarDayBoundaries(t *testing.T) {
	for _, test := range []struct {
		zone, date, utc string
	}{
		{"America/Sao_Paulo", "2018-11-04", "2018-11-04T03:00:00Z"},
		{"America/New_York", "2026-11-01", "2026-11-01T04:00:00Z"},
		{"America/New_York", "2026-11-02", "2026-11-02T05:00:00Z"},
	} {
		loc, err := time.LoadLocation(test.zone)
		if err != nil {
			t.Fatal(err)
		}
		if got := startOfDay(test.date, loc).UTC().Format(time.RFC3339); got != test.utc {
			t.Errorf("%s %s: %s", test.zone, test.date, got)
		}
	}
}

func TestPresentationRootBudget(t *testing.T) {
	board := Board{Object: "Deal", GroupBy: "stage", Query: records.Query{Fields: []string{}, Limit: 100}, Columns: []Column{{Value: "a"}, {Value: "b"}}}
	if _, err := board.Pages(); err != nil {
		t.Fatal(err)
	}
	board.Query.Limit = 101
	if _, err := board.Pages(); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("oversized board", err)
	}
	board.Query.Limit = 50
	board.Columns[1].Value = "a"
	if _, err := board.Pages(); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("duplicate column", err)
	}
	cal := Calendar{From: "2026-01-01", To: "2026-01-02", TimeZone: "UTC", Sources: []Source{{Query: records.Query{Limit: 200}}, {Query: records.Query{Limit: 1}}}}
	if _, err := cal.Location(); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("oversized calendar", err)
	}
	cal.Sources = cal.Sources[:1]
	cal.TimeZone = "Local"
	if _, err := cal.Location(); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("ambient timezone", err)
	}
}

func TestPipelineMetricContract(t *testing.T) {
	metric := PipelineMetric{Field: "stage", Operation: "transition_count", From: "2026-03-02T03:00:00+03:00", To: "2026-03-02T00:00:01Z"}
	d := Dataset{Object: "Deal", Kind: "chart", PipelineMetric: &metric}
	if err := d.Validate(); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*Dataset){
		func(d *Dataset) { d.Kind = "activity" },
		func(d *Dataset) { d.Measures = []Measure{{Op: "count"}} },
		func(d *Dataset) { d.GroupBy = []string{"stage"} },
		func(d *Dataset) { d.Query.Limit = 1 },
		func(d *Dataset) { d.PipelineMetric.From = "2026-03-01" },
		func(d *Dataset) { d.PipelineMetric.To = "2026-03-02T00:00:00Z" },
		func(d *Dataset) { d.PipelineMetric.To = "2026-03-02T00:00:00" },
		func(d *Dataset) { d.PipelineMetric.Operation = "count" },
		func(d *Dataset) { d.PipelineMetric.Field = "" },
	} {
		m := metric
		bad := d
		bad.PipelineMetric = &m
		change(&bad)
		if !errors.Is(bad.Validate(), records.ErrInvalid) {
			t.Fatalf("accepted %+v %+v", bad, m)
		}
	}
}
