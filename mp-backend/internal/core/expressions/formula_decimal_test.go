package expressions

import (
	"errors"
	"testing"

	"mpcrm/internal/core/expressions/formula"
)

func TestLazyFormulaAndRounding(t *testing.T) {
	fields := map[string]Value{"cost": {Kind: "decimal", Data: "0.1"}, "units": {Kind: "integer", Data: int64(3)}, "empty": {Kind: "integer"}, "active": {Kind: "boolean", Data: true}, "label": {Kind: "text", Data: "chosen"}}
	for _, tc := range []struct {
		source string
		want   any
	}{
		{"{cost}/{units}", "0.033333333333333333333333"},
		{"{empty}/{units}", "0"},
		{"1 / 3 * 3", "0.999999999999999999999999"},
		{"-0.000000000000000000000001 / 2", "-0.000000000000000000000001"},
		{"ROUND(-2.01 / 2,2)", "-1.01"},
		{"IF({active}, {cost}, 1/0)", "0.1"},
		{"IF({units} > 3, 1/{empty}, 4)", "4"},
		{"IF({units} != 3, 1/0, 7)", "7"},
		{"IF({empty}=0, 1/0, 3)", "3"},
		{"IF({active}, {label}, {skip})", "chosen"},
	} {
		prog, err := formula.Compile(tc.source, func(path string) (string, error) {
			if path == "skip" {
				return "text", nil
			}
			return fields[path].Kind, nil
		})
		if err != nil {
			t.Error(tc.source, err)
			continue
		}
		got, err := EvaluateProgram(prog, fields)
		if err != nil || got.Data != tc.want {
			t.Error(tc.source, got, err)
		}
	}
	for _, source := range []string{"{cost}/0", "{cost}/{empty}", "IF({active},1/0,4)"} {
		prog, err := formula.Compile(source, func(path string) (string, error) { return fields[path].Kind, nil })
		if err != nil {
			t.Fatal(source, err)
		}
		if _, err := EvaluateProgram(prog, fields); !errors.Is(err, ErrDivisionByZero) {
			t.Error(source, err)
		}
	}
}

func TestIntermediatePowerLimit(t *testing.T) {
	for _, source := range []string{"IF(POWER(POWER(0.01,100),100)>0,1,0)", "IF(POWER(POWER(10,100),100)>0,1,0)"} {
		p, err := formula.Compile(source, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := EvaluateProgram(p, nil); !errors.Is(err, ErrCalculationOverflow) {
			t.Error(source, err)
		}
	}
}
