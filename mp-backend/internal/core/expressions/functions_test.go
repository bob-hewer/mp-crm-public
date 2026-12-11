package expressions

import "testing"

func TestFunctionHintsMatchValidation(t *testing.T) {
	seen := map[string]bool{}
	for _, fn := range Functions() {
		if seen[fn.Name] || len(fn.Arguments) == 0 || fn.Example == "" {
			t.Fatal(fn)
		}
		seen[fn.Name] = true
		for _, arg := range fn.Arguments {
			if arg.HintKey == "" || len(arg.Kinds) == 0 {
				t.Fatal(arg)
			}
		}
		nodes := 0
		if _, err := parseFormula(fn.Example, "eq", &nodes); err != nil {
			t.Errorf("%s: %v", fn.Example, err)
		}
	}
	for _, tc := range []struct {
		name  string
		kinds []string
		ok    bool
	}{
		{"SUM", []string{"integer", "decimal"}, true},
		{"SUM", []string{"decimal[]", "decimal"}, false},
		{"SUM", []string{"text"}, false},
		{"ROUND", []string{"integer"}, true},
		{"COUNT", []string{"uuid[]"}, true},
		{"COUNT_DISTINCT", []string{"date", "boolean"}, false},
		{"ABS", []string{"integer[]"}, false},
		{"MAX", nil, false},
	} {
		if (ValidateArguments(tc.name, tc.kinds) == nil) != tc.ok {
			t.Error(tc)
		}
	}
}
