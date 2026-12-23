package formula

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

		if _, err := ParseFormula(fn.Example); err != nil {
			t.Errorf("%s: %v", fn.Example, err)
		}
	}
	for _, tc := range []struct {
		name  string
		kinds []string
		ok    bool
	}{
		{"ANY", []string{"boolean[]"}, true},
		{"ALL", []string{"boolean[]"}, true},
		{"ANY", []string{"boolean"}, false},
		{"ALL", []string{"text[]"}, false},
		{"SUM", []string{"integer", "decimal"}, true},
		{"SUM", []string{"decimal[]", "decimal"}, false},
		{"SUM", []string{"text"}, false},
		{"ROUND", []string{"integer"}, true},
		{"COUNT", []string{"uuid[]"}, true},
		{"COUNT_DISTINCT", []string{"date", "boolean"}, false},
		{"ABS", []string{"integer[]"}, false},
		{"MAX", nil, false},
		{"MAX", []string{"datetime[]"}, true},
		{"MAX", []string{"date", "datetime"}, false},
		{"MIN", []string{"date", "date"}, true},
		{"SUM", []string{"date"}, false},
		{"IS_NULL", []string{"text"}, true},
		{"IS_EMPTY", []string{"text"}, true},
		{"CONTAINS", []string{"text", "text"}, true},
		{"REPLACE", []string{"text", "text", "text"}, true},
		{"TRIM", []string{"text"}, true},
		{"LENGTH", []string{"text"}, true},
		{"POWER", []string{"decimal", "integer"}, true},
		{"MOD", []string{"decimal", "decimal"}, true},
		{"AND", []string{"boolean", "boolean"}, true},
		{"OR", []string{"boolean", "boolean", "boolean"}, true},
		{"AND", []string{"boolean", "text"}, false},
		{"LEFT", []string{"text", "decimal"}, true},
		{"RIGHT", []string{"text", "integer"}, true},
		{"SUBSTRING", []string{"text", "decimal"}, true},
		{"SUBSTRING", []string{"text", "integer", "decimal"}, true},
		{"CONCAT", []string{"text", "integer", "boolean"}, true},
		{"LENGTH", []string{"text[]"}, false},
		{"NOT", []string{"boolean"}, true},
		{"NOT", []string{"text"}, false},
		{"CEIL", []string{"decimal"}, true},
		{"FLOOR", []string{"integer"}, true},
	} {
		if (ValidateArguments(tc.name, tc.kinds) == nil) != tc.ok {
			t.Error(tc)
		}
	}
}
