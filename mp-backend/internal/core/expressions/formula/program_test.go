package formula

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestClockDependency(t *testing.T) {
	for _, tc := range []struct {
		source string
		clock  bool
	}{
		{"TODAY()", true},
		{"NOW()", true},
		{"DATE_ADD({day}, DURATION(1, \"D\"))", false},
		{"DATE_SUBTRACT(TODAY(), DURATION(1, \"D\"))", true},
	} {
		p, err := Compile(tc.source, func(key string) (string, error) {
			if key == "unit" {
				return "text", nil
			}
			return "date", nil
		})
		if err != nil {
			t.Fatalf("%s: %v", tc.source, err)
		}
		if p.UsesClock() != tc.clock {
			t.Errorf("%s: clock=%v", tc.source, p.UsesClock())
		}
	}
}

func TestCompileEditorSource(t *testing.T) {
	kinds := map[string]string{"qty": "integer", "price": "decimal", "name": "text", "names": "text[]", "deals.price": "decimal[]", "$source.limit": "decimal"}
	for _, tc := range []struct{ source, op, result, paths string }{
		{"{qty} * {price}", "*", "decimal", "qty,price"},
		{"{{{qty} * {price}}}", "*", "decimal", "qty,price"},
		{"{{ {qty} }}", "field", "integer", "qty"},
		{"{{ SUM({deals.price}) }}", "call", "decimal", "deals.price"},
		{`JOIN({names}, ", ")`, "call", "text", "names"},
		{"{name} — {{ ROUND({price} * {qty}, 2) }} / {name}", "template", "text", "name,price,qty"},
		{"{name} - {qty}", "template", "text", "name,qty"},
		{"{{1}}{{2}}", "template", "text", ""},
		{"Сумма {price} * {qty}", "template", "text", "price,qty"},
		{"{$source.limit} - {price}", "-", "decimal", "$source.limit,price"},
		{"№ {qty}", "template", "text", "qty"},
		{"Договор № {qty}", "template", "text", "qty"},
	} {
		calls := map[string]int{}
		prog, err := Compile(tc.source, func(path string) (string, error) { calls[path]++; return kinds[path], nil })
		if err != nil {
			t.Errorf("%s: %v", tc.source, err)
			continue
		}
		if prog.Version != 1 || prog.Result != tc.result || prog.Root.Op != tc.op || strings.Join(prog.Dependencies, ",") != tc.paths {
			t.Errorf("%s: %+v %+v", tc.source, prog, prog.Root)
		}
		for key, n := range calls {
			if n != 1 {
				t.Errorf("%s resolved %d times", key, n)
			}
		}
	}
	p, err := Compile(`JOIN({names}, ", ")`, func(path string) (string, error) { return kinds[path], nil })
	if err != nil {
		t.Fatal(err)
	}
	if got := p.Root.Args[1]; got.Op != "text" || got.Value != ", " {
		t.Fatalf("quoted separator: %+v", got)
	}
	p, err = Compile("Итого {{ {qty} * {price} }}", func(path string) (string, error) { return kinds[path], nil })
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(p.Root)
	if err != nil || string(b) != `{"op":"template","args":[{"op":"text","value":"Итого "},{"op":"*","args":[{"op":"field","path":"qty"},{"op":"field","path":"price"}]}]}` {
		t.Error(string(b), err)
	}
	for _, s := range []string{"", "   ", "{missing}", "{{{name} * 2}}", "SUM({qty}", "{qty} +", "{{ SUM({qty}) }", "{}", "{{ }}", "{{{{1}}}}", "{deals.price}", "Цена {deals.price}", "{price} + {missing}", "{price} / / 2", "{{qty}}", "{x y}", "{{ 1 }} }", "FOO({qty})", strings.Repeat("{{1}}", 64), strings.Repeat("x", MaxBytes+1)} {
		if p, err := Compile(s, func(path string) (string, error) {
			if kinds[path] == "" {
				return "", ErrInvalid
			}
			return kinds[path], nil
		}); err == nil {
			t.Errorf("accepted %.80q: %+v", s, p)
		}
	}
}

func TestInvalidReferenceIsBoundOnce(t *testing.T) {
	calls := 0
	_, err := Compile("{a} + 1", func(string) (string, error) { calls++; return "", ErrInvalid })
	if err == nil || calls != 1 {
		t.Fatal(err, calls)
	}
}
