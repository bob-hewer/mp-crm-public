package formula

import (
	"encoding/json"
	"os"
	"testing"
)

func TestFunctionTranslations(t *testing.T) {
	for _, lang := range []string{"en", "ru"} {
		raw, err := os.ReadFile("../../../../../mp-frontend/resources/i18n/" + lang + "/app.json")
		if err != nil {
			t.Fatal(err)
		}
		var translations map[string]string
		if err := json.Unmarshal(raw, &translations); err != nil {
			t.Fatal(err)
		}
		for _, fn := range Functions() {
			if fn.ResultHintKey != "" && translations[fn.ResultHintKey] == "" {
				t.Errorf("%s missing %s", lang, fn.ResultHintKey)
			}
			for _, arg := range fn.Arguments {
				if translations[arg.HintKey] == "" {
					t.Errorf("%s missing %s", lang, arg.HintKey)
				}
			}
		}
	}
}

func TestFunctionHintsMatchValidation(t *testing.T) {
	seen := map[string]bool{}
	for _, fn := range Functions() {
		if seen[fn.Name] || fn.Example == "" {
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
		{"MIN", []string{"datetime[]"}, true},
		{"MAX", []string{"date[]"}, true},
		{"FIRST", []string{"datetime[]"}, true},
		{"LAST", []string{"date[]"}, true},
		{"TODAY", []string{}, true},
		{"NOW", []string{}, true},
		{"DURATION", []string{"integer", "text"}, true},
		{"DURATION", []string{"decimal", "text"}, true},
		{"DATE_DIFF", []string{"date", "date"}, true},
		{"DATE_DIFF", []string{"datetime", "datetime"}, true},
		{"DATE_DIFF", []string{"date", "datetime"}, true},
		{"DATE_DIFF", []string{"datetime", "date"}, true},
		{"DATE_ADD", []string{"date", "integer"}, true},
		{"DATE_ADD", []string{"datetime", "integer"}, true},
		{"DATE_SUBTRACT", []string{"date", "integer"}, true},
		{"DATE_SUBTRACT", []string{"datetime", "integer"}, true},
	} {
		if (ValidateArguments(tc.name, tc.kinds) == nil) != tc.ok {
			t.Error(tc)
		}
	}
	for _, tc := range []struct {
		name, kinds, want string
	}{
		{"MIN", "datetime[]", "datetime"},
		{"MAX", "date[]", "date"},
		{"FIRST", "datetime[]", "datetime"},
		{"LAST", "date[]", "date"},
	} {
		got, err := CallResult(tc.name, []string{tc.kinds})
		if err != nil || got != tc.want {
			t.Errorf("%s(%s): got %q, %v, want %q", tc.name, tc.kinds, got, err, tc.want)
		}
	}
}

func TestInvalidClockArity(t *testing.T) {
	for _, source := range []string{"NOW(1)", "TODAY(1)"} {
		if _, err := Compile(source, nil); err == nil {
			t.Fatalf("%s accepted an argument", source)
		}
	}
}
