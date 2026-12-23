package expressions

import (
	"errors"
	"testing"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/records"
)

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
		{`"quoted plain text"`, `"quoted plain text"`, false},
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
