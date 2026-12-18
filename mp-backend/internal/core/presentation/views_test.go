package presentation

import (
	"errors"
	"slices"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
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

func TestCalendarMappedCivilEnd(t *testing.T) {
	cat, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Deal.json": {Data: []byte(`{"fields":{"from":{"type":"date"},"until":{"type":"date"},"other":{"type":"date"}},
			"settings":{"scheduleStartField":"from","scheduleEndField":"until"}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"until", "other"} {
		mapped := field == "until"
		src := Source{Object: "Deal", StartField: "from", EndField: field}
		cal := Calendar{From: "2026-03-08", To: "2026-03-09", Sources: []Source{src}}
		q, err := cal.PageQuery(0, time.UTC, true, cat)
		if err != nil {
			t.Fatal(err)
		}
		filter, err := expressions.Parse(q.Filter, "")
		if err != nil {
			t.Fatal(err)
		}
		for _, test := range []struct {
			start, end string
			match      bool
		}{
			{cal.From, cal.From, mapped},
			{"2026-03-07", cal.From, mapped},
			{cal.From, "2026-03-07", false},
			{cal.From, cal.To, true},
			{cal.To, "2026-03-10", false},
		} {
			match, err := expressions.Evaluate(filter, func(key string) (expressions.Value, error) {
				value := test.start
				if key == field {
					value = test.end
				}
				return expressions.Value{Kind: "date", Data: value}, nil
			})
			if err != nil || match == expressions.Unknown || (match == expressions.True) != test.match {
				t.Fatalf("%s overlap %+v: %v %v", field, test, match, err)
			}
		}
		move := CalendarMove{Target: Target{Object: "Deal"}, StartField: "from", EndField: field, Start: cal.From, End: cal.To}
		change, err := move.Change(cat)
		want := cal.To
		if mapped {
			want = cal.From
		}
		if err != nil || change.Values[field] != want || change.Values["from"] != cal.From {
			t.Fatal(field, change.Values, err)
		}
		move.End = cal.From
		if _, err := move.Change(cat); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("accepted empty move", field, err)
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

func TestKanbanRequiresSingleEnum(t *testing.T) {
	load := func(group string) (*metadata.Catalog, error) {
		return metadata.Load(resources.Factory(), fstest.MapFS{
			"definition/objects/Deal.json": {Data: []byte(`{"fields":{
				"phase":{"type":"enum","settings":{"options":["a","b"]}},
				"free":{"type":"enum","settings":{"allowCustomOptions":true,"options":["a","b"]}},
				"flag":{"type":"boolean"},"tagsList":{"type":"multi_enum","settings":{"options":["a","b"]}}
			},"settings":{"kanbanField":"` + group + `","kanbanTotalField":"flag","kanbanTotalOperation":"count"}}`)},
		})
	}
	cat, err := load("phase")
	if err != nil {
		t.Fatal(err)
	}
	settings, ok := cat.AvailableObjectSettings("Deal")
	if !ok || !slices.Equal(settings["kanbanField"].Choices, []string{"free", "phase"}) ||
		!slices.Contains(settings["kanbanTotalField"].Choices, "flag") {
		t.Fatal("grouping and total candidates", settings)
	}
	if _, err := load("free"); err != nil || !BoardField(cat, "Deal", "free") {
		t.Fatal("extensible catalog", err)
	}
	for _, field := range []string{"flag", "tagsList", "name"} {
		if _, err := load(field); err == nil || BoardField(cat, "Deal", field) {
			t.Errorf("accepted Kanban grouping %q", field)
		}
	}
	for _, manual := range []bool{false, true} {
		board := Board{Object: "Deal", GroupBy: "phase", Manual: manual,
			Query: records.Query{Fields: []string{}, FilterText: "flag = true"}, Columns: []Column{{Value: "a"}, {Value: nil}}}
		if _, err := board.Pages(); err != nil {
			t.Fatal("boolean filter", manual, err)
		}
		board.Columns[0].Value = true
		if _, err := board.Pages(); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("boolean column", manual, err)
		}
		move := BoardMove{Target: Target{Object: "Deal", Version: 1}, GroupBy: "phase", Value: "a"}
		if manual {
			move.Position = &BoardPosition{BoardVersion: 1}
		}
		if _, err := move.Change(cat); err != nil {
			t.Fatal("fixed enum move", manual, err)
		}
		move.GroupBy = "free"
		if _, err := move.Change(cat); err != nil {
			t.Fatal("extensible enum move", manual, err)
		}
		move.GroupBy, move.Value = "flag", true
		if _, err := move.Change(cat); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("checkbox move", manual, err)
		}
	}
	d := Dataset{Object: "Deal", Kind: "chart", GroupBy: []string{"flag"}, Measures: []Measure{{Op: "count"}}}
	if err := d.Validate(); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Drilldown([]any{true}); err != nil {
		t.Fatal("boolean chart drilldown", err)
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
