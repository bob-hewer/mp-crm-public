package formula

import (
	"errors"
	"reflect"
	"strings"
	"testing"
)

func TestTaggedFormulaAndType(t *testing.T) {
	kinds := map[string]string{"qty": "integer", "price": "decimal", "deals.price": "decimal[]", "$source.limit": "integer", "title": "text", "tags": "text[]"}
	kindOf := func(path string) (string, error) {
		kind, ok := kinds[path]
		if !ok {
			return "", ErrInvalid
		}
		return kind, nil
	}
	for _, tc := range []struct{ text, legacy, kind string }{
		{"{qty} * {price}", "qty * price", "decimal"},
		{"{{{qty} * {price}}}", "qty * price", "decimal"},
		{"[qty] * [price]", "qty * price", "decimal"},
		{"{{ [qty] * [price] }}", "qty * price", "decimal"},
		{"SUM([deals.price])", "sum(deals.price)", "decimal"},
		{"{{[$source.limit]}}", "$source.limit", "integer"},
		{"{{ [title] }}", "title", "text"},
		{"[tags]", "tags", "text[]"},
		{"ROUND([price], 2)", "round(price,2)", "decimal"},
		{"COUNT([tags])", "count(tags)", "decimal"},
		{"[$source.limit]-[qty]", "$source.limit-qty", "decimal"},
	} {
		f, err := ParseFormula(tc.text)
		if err != nil {
			t.Errorf("%s: %v", tc.text, err)
			continue
		}
		legacy, err := ParseFormula(tc.legacy)
		if err != nil || !reflect.DeepEqual(f, legacy) {
			t.Error(tc.text, f, legacy, err)
		}
		if got, err := f.ResultKind(kindOf); err != nil || got != tc.kind {
			t.Error(tc.text, got, tc.kind, err)
		}
	}
	for _, expr := range []string{"[title]*2", "[missing]", "SUM([tags])", "MAX([deals.price],2)", "ABS([title])", "ROUND([tags],2)"} {
		f, err := ParseFormula(expr)
		if err != nil {
			t.Fatal(expr, err)
		}
		if _, err := f.ResultKind(kindOf); !errors.Is(err, ErrInvalid) {
			t.Error(expr, err)
		}
	}
	for _, expr := range []string{"[]", "[1]", "[qty", "qty]", "[qty+x]", "[[qty]]", "[sum](qty)", "[a.b.c.d]", "[$source.]", "{{}}", "{{ [qty] }} and {{ [price] }}", "text {{[qty]}}", "{{[qty]}} suffix", "{{{{[qty]}}}}", "{{ [qty] }", strings.Repeat(" ", 16<<10) + "1"} {
		if _, err := ParseFormula(expr); !errors.Is(err, ErrInvalid) {
			t.Errorf("accepted %.80q", expr)
		}
	}
}
