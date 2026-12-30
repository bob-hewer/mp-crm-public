package expressions

import (
	"fmt"
	"testing"
	"time"

	"mpcrm/internal/core/records"
)

func TestCalendarPeriods(t *testing.T) {
	env := Environment{Now: time.Date(2026, 1, 1, 0, 5, 0, 0, time.UTC)}
	for _, tc := range []struct{ context, start, end string }{
		{"currentWeek", "2025-12-29", "2026-01-05"},
		{"previousWeek", "2025-12-22", "2025-12-29"},
		{"currentMonth", "2026-01-01", "2026-02-01"},
		{"previousMonth", "2025-12-01", "2026-01-01"},
		{"currentQuarter", "2026-01-01", "2026-04-01"},
		{"previousQuarter", "2025-10-01", "2026-01-01"},
		{"currentYear", "2026-01-01", "2027-01-01"},
		{"previousYear", "2025-01-01", "2026-01-01"},
	} {
		for _, operator := range []string{"=", "!="} {
			n, err := Parse(nil, "date "+operator+" $context."+tc.context)
			if err != nil || !n.UsesClock() {
				t.Fatal(tc, err)
			}
			for _, date := range []any{tc.start, tc.end, nil} {
				want := date != nil && (date == tc.start) == (operator == "=")
				got, err := env.Evaluate(n, func(string) (Value, error) { return Value{Kind: "date", Data: date}, nil })
				if err != nil || got != truth(want) {
					t.Fatal(tc, operator, date, got, err)
				}
			}
		}
	}
	// Use a single parsed predicate across the year boundary. Neither the
	// caller's local zone nor a client's date may determine the bounds.
	for _, tc := range []struct {
		context, zone, now, value string
		want                      Truth
	}{
		{"currentYear", "Europe/Moscow", "2026-12-31T21:00:00Z", "2027-01-01T00:00:00+03:00", True},
		{"currentYear", "UTC", "2026-12-31T21:00:00Z", "2027-01-01T00:00:00+03:00", True},
		{"currentYear", "UTC", "2027-01-01T00:00:00Z", "2027-01-01T00:00:00+03:00", False},
		{"currentWeek", "America/New_York", "2026-03-08T22:00:00Z", "2026-03-09T03:59:59Z", True},
		{"currentWeek", "America/New_York", "2026-03-08T22:00:00Z", "2026-03-09T04:00:00Z", False},
	} {
		n, err := Parse([]byte(fmt.Sprintf(`{"field":"at","op":"eq","value":{"context":%q,"timeZone":%q}}`, tc.context, tc.zone)), "")
		if err != nil {
			t.Fatal(tc, err)
		}
		env.Now, err = time.Parse(time.RFC3339, tc.now)
		if err != nil {
			t.Fatal(err)
		}
		got, err := env.Evaluate(n, func(string) (Value, error) { return Value{Kind: "datetime", Data: tc.value}, nil })
		if err != nil || got != tc.want {
			t.Fatal(tc, got, err)
		}
	}
	for _, text := range []string{"at > $context.currentMonth", "at = $context.unknown", "at = $context.currentQuarter"} {
		n, err := Parse(nil, text)
		if err == nil {
			_, err = env.Evaluate(n, func(string) (Value, error) { return Value{Kind: "text", Data: "bad"}, nil })
		}
		if err == nil {
			t.Error("accepted incompatible period", text)
		}
	}
}

func TestEnvironmentInputs(t *testing.T) {
	id := records.NewID()
	env := Environment{Actor: id, Now: time.Date(2026, 1, 1, 22, 10, 0, 0, time.UTC)}
	load := func(key string) (Value, error) {
		switch key {
		case "owner":
			return Value{Kind: "relation", Data: []string{id}}, nil
		case "day":
			return Value{Kind: "date", Data: "2026-01-02"}, nil
		case "at":
			return Value{Kind: "datetime", Data: "2026-01-01T22:10:00Z"}, nil
		}
		return Value{}, records.ErrInvalid
	}
	tree, err := Parse([]byte(`{"op":"and","args":[{"field":"owner","op":"has","value":{"context":"actor"}},{"field":"day","op":"eq","value":{"context":"today","timeZone":"Europe/Moscow"}},{"field":"at","op":"eq","value":{"context":"now"}}]}`), "")
	if err != nil {
		t.Fatal(err)
	}
	if !tree.UsesClock() {
		t.Fatal("missed a clock parameter in a conjunction")
	}
	if v, err := env.Evaluate(tree, load); err != nil || v != True {
		t.Fatal(v, err)
	}
	if _, err := Evaluate(tree, load); err == nil {
		t.Fatal("missing actor")
	}
	other := env
	other.Actor = records.NewID()
	if v, err := other.Evaluate(tree, load); err != nil || v != False {
		t.Fatal(v, err)
	}
	for text, clock := range map[string]bool{"day > $context.today": true, "at = $context.now": true, "owner has $context.actor": false} {
		n, err := Parse(nil, text)
		if err != nil {
			t.Fatal(text, err)
		}
		if n.UsesClock() != clock {
			t.Errorf("%s: expected clock dependency %v", text, clock)
		}
		if v, err := env.Evaluate(n, load); err != nil || v != True {
			t.Fatal(text, v, err)
		}
	}
	for _, raw := range []string{`{"context":"actor","field":"x"}`, `{"context":"today","timeZone":"Local"}`, `{"context":"today","timeZone":"No/Such"}`, `{"context":"unknown"}`, `{"context":"actor"}`} {
		n, err := Parse([]byte(`{"op":"eq","field":"day","value":`+raw+`}`), "")
		if err == nil {
			_, err = env.Evaluate(n, load)
		}
		if err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}

func TestFormulaClockFilter(t *testing.T) {
	env := Environment{Now: time.Date(2026, 1, 1, 0, 0, 0, 123456789, time.UTC)}
	node, err := Parse([]byte(`{"expr":"MAX(NOW(),NOW())","op":"eq","value":"2026-01-01T00:00:00.123456Z"}`), "")
	if err != nil {
		t.Fatal(err)
	}
	if !node.UsesClock() {
		t.Error("missing clock refresh")
	}
	got, err := env.Evaluate(node, func(key string) (Value, error) { return Value{}, fmt.Errorf("unbound path %s", key) })
	if err != nil || got != True {
		t.Fatalf("clock condition: %v, %v", got, err)
	}
}
