package expressions

import (
	"errors"
	"testing"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/records"
)

func TestEvaluateProgram(t *testing.T) {
	fields := map[string]Value{
		"qty":     {Kind: "integer", Data: int64(3)},
		"price":   {Kind: "decimal", Data: "0.10"},
		"paid":    {Kind: "boolean", Data: true},
		"notes":   {Kind: "text"},
		"dates":   {Kind: "datetime[]", Data: []any{"2026-03-01T10:01:02.03+03:00", nil}},
		"instant": {Kind: "datetime", Data: "2026-03-01T10:01:02.03+03:00"},
		"secret":  {Kind: "text", Inaccessible: true},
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
	} {
		p, err := formula.Compile(tc.source, func(key string) (string, error) { return fields[key].Kind, nil })
		if err != nil {
			t.Fatal(err)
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
