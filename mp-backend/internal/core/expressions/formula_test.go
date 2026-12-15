package expressions

import (
	"encoding/json"
	"errors"
	"fmt"

	"strings"
	"testing"

	"mpcrm/internal/core/records"
)

func TestFormulaConditions(t *testing.T) {
	values := map[string]Value{
		"qty":                   {Kind: "integer", Data: int64(3)},
		"company.rate":          {Kind: "decimal", Data: "0.1"},
		"$source.company.limit": {Kind: "decimal", Data: "1.3"},
		"used":                  {Kind: "integer", Data: int64(1)},
		"empty":                 {Kind: "decimal"},
		"hidden":                {Kind: "integer", Inaccessible: true},
		"text":                  {Kind: "text", Data: "1"},
		"active":                {Kind: "boolean", Data: true},
		"labels":                {Kind: "text[]", Data: []string{"abc"}},
	}
	resolve := func(path string) (Value, error) {
		v, ok := values[path]
		if !ok {
			return Value{}, records.ErrInvalid
		}
		return v, nil
	}
	for _, tc := range []struct {
		raw  string
		want Truth
	}{
		{`{"expr":"qty * company.rate","op":"eq","value":{"expr":"$source.company.limit - used"}}`, True},
		{`{"expr":"0.1 + 0.2","op":"eq","value":"0.3"}`, True},
		{`{"expr":"qty-2*used","op":"eq","value":{"field":"used"}}`, True},
		{`{"expr":"(qty-2)*(-used + 4)","op":"eq","value":3}`, True},
		{`{"expr":"0.2 + 0.1 + 1","op":"gte","value":{"source":"company.limit"}}`, True},
		{`{"field":"qty","op":"lt","value":{"expr":"qty+0.00000000000000000000000001"}}`, True},
		{`{"expr":"-qty*2","op":"gt","value":-6}`, False},
		{`{"expr":"qty - used - 2","op":"eq","value":0}`, True},
		{`{"expr":"empty * qty + used","op":"lte","value":1}`, True},
		{`{"expr":"empty","op":"eq","value":0}`, False},
		{`{"expr":"empty","op":"eq","value":{"field":"empty"}}`, True},
		{`{"expr":"empty","op":"ne","value":1}`, True},
		{`{"expr":"empty","op":"lt","value":1}`, False},
		{`{"op":"not","args":[{"expr":"0 * hidden","op":"eq","value":0}]}`, Unknown},
	} {
		n, err := Parse(json.RawMessage(tc.raw), "")
		if err != nil {
			t.Errorf("%s: %v", tc.raw, err)
			continue
		}
		got, err := Evaluate(n, resolve)
		if err != nil || got != tc.want {
			t.Error(tc.raw, got, tc.want, err)
		}
	}
	for _, raw := range []string{
		`{"expr":"text+1","op":"eq","value":2}`,
		`{"expr":"labels","op":"contains","value":"1"}`,
		`{"expr":"qty","op":"contains","value":"1"}`,
		`{"expr":"active","op":"lt","value":true}`,
		`{"field":"active","op":"eq","value":{"expr":"qty"}}`,
		`{"expr":"qty","op":"eq","value":{"field":"text"}}`,
	} {
		n, err := Parse(json.RawMessage(raw), "")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := Evaluate(n, resolve); !errors.Is(err, records.ErrInvalid) {
			t.Error(raw, err)
		}
	}
}

func TestRejectInvalidFormula(t *testing.T) {
	for _, expr := range []string{
		"", " ", "qty // 0", "a+", "1.2.3", "1e2", "02", "1 2", "a b", "a(b)", "(x", "x)", "(x % 3)", "x == 2", "x.y.z.w", "$source.", "$source.a.b.c.d", "x; --", strings.Repeat("-", 10) + "1", strings.Repeat("x+", 10) + "x", strings.Repeat("(", 10) + "1" + strings.Repeat(")", 10), strings.Repeat("1", 1001),
	} {
		raw := json.RawMessage(fmt.Sprintf(`{"expr":%q,"op":"eq","value":1}`, expr))
		if _, err := Parse(raw, ""); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %.80q", expr)
		}
	}
	for _, raw := range []string{
		`{"expr":"a","field":"x","op":"eq","value":1}`,
		`{"expr":1,"op":"eq","value":1}`,
		`{"expr":"a","op":"eq","value":{"expr":"x","source":"a"}}`,
		`{"field":"a","op":"oneOf","value":{"expr":"1+1"}}`,
		`{"field":"a","op":"eq","value":{"expr":123}}`,
	} {
		if _, err := Parse(json.RawMessage(raw), ""); !errors.Is(err, records.ErrInvalid) {
			t.Error("accepted", raw)
		}
	}
}

func TestOperandsAndBudget(t *testing.T) {
	for _, tc := range []struct{ raw, left, right string }{
		{`{"expr":"amount+2","op":"gte","value":-1.22}`, "+", ""},
		{`{"field":"qty","op":"lt","value":{"expr":"$source.limit"}}`, "field", "source"},
		{`{"expr":"-2","op":"eq","value":{"field":"balance"}}`, "-", "field"},
		{`{"expr":"x","op":"eq","value":{"source":"balance"}}`, "field", "source"},
	} {
		n, err := Parse(json.RawMessage(tc.raw), "")
		if err != nil {
			t.Fatal(err)
		}
		l, r := n.Operands()
		if l == nil || l.Op != tc.left || (tc.right == "" && (r != nil || n.Value == nil)) || (tc.right != "" && (r == nil || r.Op != tc.right)) {
			t.Error(l, r, tc)
		}
	}
	// A balanced formula with 16 leaves is exactly 31 nodes. Both sides
	// plus the comparison and a unary condition consume all 64 nodes.
	expr := "qty"
	for range 4 {
		expr = "(" + expr + "+" + expr + ")"
	}
	raw := fmt.Sprintf(`{"op":"not","args":[{"expr":%q,"op":"eq","value":{"expr":%q}}]}`, expr, expr)
	if _, err := Parse(json.RawMessage(raw), ""); err != nil {
		t.Fatal(err)
	}
	if _, err := Parse(json.RawMessage(`{"op":"not","args":[`+raw+`]}`), ""); !errors.Is(err, records.ErrInvalid) {
		t.Error("exceeded combined budget", err)
	}
	if _, err := Parse(json.RawMessage(fmt.Sprintf(`{"expr":%q,"op":"eq","value":1}`, expr+"+1")), ""); !errors.Is(err, records.ErrInvalid) {
		t.Error("exceeded formula budget", err)
	}
}

func TestFormulaErrorsAtRecordBoundary(t *testing.T) {
	if _, err := Parse(json.RawMessage(`{"op":"eq","expr":"ROUND(1,99)","value":2}`), ""); !errors.Is(err, records.ErrInvalid) {
		t.Error(err)
	}
}
