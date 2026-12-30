package expressions

import (
	"errors"
	"testing"
	"time"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/records"
)

func TestDateFormulaFunctions(t *testing.T) {
	fields := map[string]Value{
		"day":      {Kind: "date", Data: "2026-03-08"},
		"endDay":   {Kind: "date", Data: "2026-03-10"},
		"instant":  {Kind: "datetime", Data: "2026-03-08T10:30:00Z"},
		"oldDay":   {Kind: "date", Data: "1900-01-01"},
		"newDay":   {Kind: "date", Data: "2000-01-01"},
		"short":    {Kind: "datetime", Data: "2026-03-08T00:00:00.49Z"},
		"half":     {Kind: "datetime", Data: "2026-03-08T03:00:00.5+03:00"},
		"long":     {Kind: "datetime", Data: "2026-03-07T23:59:59.1Z"},
		"duration": {Kind: "integer", Data: int64(86400)},
	}
	now := time.Date(2026, 3, 8, 7, 30, 0, 0, time.UTC)
	for _, tc := range []struct {
		source string
		kind   string
		want   any
	}{
		{"TODAY()", "date", "2026-03-08"},
		{"NOW()", "datetime", "2026-03-08T07:30:00Z"},
		{`DURATION(14, "D")`, "integer", int64(1209600)},
		{"DATE_DIFF({day}, {endDay})", "integer", int64(172800)},
		{"DATE_DIFF({endDay}, {day})", "integer", int64(172800)},
		{"DATE_DIFF({day}, {day})", "integer", int64(0)},
		{"DATE_DIFF({oldDay}, {newDay})", "integer", int64(3155673600)},
		{"DATE_DIFF({day}, {short})", "integer", int64(0)},
		{"DATE_DIFF({half}, {day})", "integer", int64(1)},
		{"DATE_DIFF({day}, {long})", "integer", int64(1)},
		{"DATE_ADD({day}, {duration})", "date", "2026-03-09"},
		{"DATE_SUBTRACT({day}, {duration})", "date", "2026-03-07"},
		{"DATE_ADD({instant}, DURATION(1, \"H\"))", "datetime", "2026-03-08T11:30:00Z"},
	} {
		p, err := formula.Compile(tc.source, func(key string) (string, error) { return fields[key].Kind, nil })
		if err != nil {
			t.Fatalf("%s: %v", tc.source, err)
		}
		resolve := func(key string) (Value, error) {
			v, ok := fields[key]
			if !ok {
				return Value{}, records.ErrInvalid
			}
			return v, nil
		}
		got, err := EvaluateProgramAt(p, resolve, now)
		if err != nil || got.Kind != tc.kind || got.Data != tc.want {
			t.Errorf("%s: got %+v %v, want %s %v", tc.source, got, err, tc.kind, tc.want)
		}
	}
}

func TestEvaluateProgram(t *testing.T) {
	fields := map[string]Value{
		"names":      {Kind: "text[]", Data: []any{"A", nil, "", "Б"}},
		"flags":      {Kind: "boolean[]", Data: []any{true, nil, false}},
		"emptyFlags": {Kind: "boolean[]", Data: []any{}},
		"nullFlags":  {Kind: "boolean[]", Data: []any{nil}},
		"qty":        {Kind: "integer", Data: int64(3)},
		"price":      {Kind: "decimal", Data: "0.10"},
		"paid":       {Kind: "boolean", Data: true},
		"unknown":    {Kind: "boolean"},
		"notes":      {Kind: "text"},
		"dates":      {Kind: "datetime[]", Data: []any{"2026-03-01T10:01:02.03+03:00", nil}},
		"instant":    {Kind: "datetime", Data: "2026-03-01T10:01:02.03+03:00"},
		"secret":     {Kind: "text", Inaccessible: true},
	}
	for _, tc := range []struct {
		source string
		want   any
		hidden bool
	}{
		{"{qty} * {price}", "0.3", false},
		{"{qty}", int64(3), false},
		{"At {instant}", "At 2026-03-01T07:01:02.03Z", false},
		{"{{ MAX({dates}) }}", "2026-03-01T07:01:02.03Z", false},
		{"P {{ ROUND({qty} * {price},2) }} {paid} {{ MAX({dates}) }} {notes}", "P 0.3 true 2026-03-01T07:01:02.03Z ", false},
		{"Protected {secret}", nil, true},
		{`{{"Visible " + {secret}}}`, nil, true},
		{`{{"Visible " + {notes}}}`, nil, false},
		{`{{"A \\ \" }} {ref}" + IF(COUNT({notes}) > 0, " " + {notes}, "")}}`, `A \ " }} {ref}`, false},
		{`"quoted plain text"`, "quoted plain text", false},
		{`JOIN({names}, ", ")`, "A, Б", false},
		{`{{ JOIN({names}, ", ") }}`, "A, Б", false},
		{`{{ FIRST({names}) }}`, "A", false},
		{`{{ LAST({names}) }}`, "Б", false},
		{`{{ ANY({flags}) }}`, true, false},
		{`{{ ALL({flags}) }}`, false, false},
		{`{{ ANY({emptyFlags}) }}`, false, false},
		{`{{ ALL({emptyFlags}) }}`, true, false},
		{`{{ ALL({nullFlags}) }}`, true, false},
		{`{{ ANY({nullFlags}) }}`, false, false},
		{`{{ POWER(2, 10) }}`, "1024", false},
		{`{{ MOD(-7, 3) }}`, "-1", false},
		{`{{ MOD(7, 0) }}`, nil, false},
		{`{{ AND({paid}, NOT({paid})) }}`, false, false},
		{`{{ OR({paid}, 1 / 0 > 0) }}`, true, false},
		{`{{ AND(NOT({paid}), 1 / 0 > 0) }}`, false, false},
		{`{{ AND({paid}, {unknown}) }}`, nil, false},
		{`{{ OR({unknown}, {paid}) }}`, true, false},
		{`{{ LEFT("Привет", 3) }}`, "При", false},
		{`{{ RIGHT("Привет", 2) }}`, "ет", false},
		{`{{ SUBSTRING("Привет", 2, 3) }}`, "иве", false},
		{`{{ SUBSTRING("Привет", 3) }}`, "вет", false},
		{`{{ LEFT("abc", 100) }}`, "abc", false},
		{`{{ LEFT("abc", -1) }}`, nil, false},
		{`{{ CONCAT("P", {qty}, {paid}, {notes}) }}`, "P3true", false},
	} {
		p, err := formula.Compile(tc.source, func(key string) (string, error) { return fields[key].Kind, nil })
		if err != nil {
			t.Fatalf("%s: %v", tc.source, err)
		}
		result, err := EvaluateProgram(p, fields)
		if tc.hidden && errors.Is(err, records.ErrForbidden) {
			continue
		}
		if err != nil || result.Kind != p.Result || result.Data != tc.want || result.Inaccessible != tc.hidden {
			t.Errorf("%s: %+v %v", tc.source, result, err)
		}
	}
}
