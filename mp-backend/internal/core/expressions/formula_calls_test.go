package expressions

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
)

func TestNumericCalls(t *testing.T) {
	values := map[string]Value{
		"qty":           {Kind: "integer", Data: int64(2)},
		"nullQty":       {Kind: "integer"},
		"missing":       {Kind: "decimal"},
		"empty":         {Kind: "decimal[]"},
		"blank":         {Kind: "text", Data: ""},
		"label":         {Kind: "text", Data: "x"},
		"prices":        {Kind: "decimal[]", Data: []any{"1.20", nil, "1.2", "3.6"}},
		"deals":         {Kind: "uuid[]", Data: []string{"16cfba19-13f1-4524-9264-0b79d2694e55"}},
		"flags":         {Kind: "boolean[]", Data: []any{true, false, true}},
		"hidden":        {Kind: "integer[]", Inaccessible: true},
		"$source.price": {Kind: "decimal", Data: "1.25"},
	}
	resolve := func(path string) (Value, error) {
		v, ok := values[path]
		if !ok {
			return Value{}, records.ErrInvalid
		}
		return v, nil
	}
	for _, tc := range []struct {
		expr, want string
		truth      Truth
	}{
		{"sum(qty, missing, -0.5)", "1.5", True},
		{"abs(-1.5) + ROUND(-1.25, 1)", "0.2", True},
		{"ROUND(2.5)", "3", True},
		{"ROUND(0.125,2)", "0.13", True},
		{"ROUND(0.125,24)", "0.125", True},
		{"mIn(qty, 3, missing)", "2", True},
		{"MAX(qty, 3.02, -10)", "3.02", True},
		{"AVG(0,0,1,nullQty)", "0.333333333333333333333333", True},
		{"COUNT_DISTINCT(1.0,1,qty,missing)", "2", True},
		{"COUNT_DISTINCT(prices)", "2", True},
		{"COUNT_DISTINCT(flags)", "2", True},
		{"countblank(blank,label)", "0", True},
		{"countblank(prices)", "1", True},
		{"COUNT(deals)", "1", True},
		{"COUNt(flags)", "3", True},
		{"AVG(prices)", "2", True},
		{"SUM(empty)", "0", True},
		{"AVG(empty)", "0", False},
		{"COUNTBLANK(MIN(empty),MAX(empty),ROUND(nullQty),ABS(missing))", "4", True},
		{"abs(ROUND(sum($source.price,qty*2),1)-1)", "4.3", True},
		{"COUNT(hidden)", "0", Unknown},
		{"SUM(hidden)*0", "0", Unknown},
	} {
		raw := json.RawMessage(fmt.Sprintf(`{"expr":%q,"op":"eq","value":%q}`, tc.expr, tc.want))
		n, err := Parse(raw, "")
		if err != nil {
			t.Errorf("%s: %v", tc.expr, err)
			continue
		}
		got, err := Evaluate(n, resolve)
		if err != nil || got != tc.truth {
			t.Error(tc.expr, got, tc.truth, err)
		}
	}
	for _, expr := range []string{"SUM(label)", "AVG(flags)", "COUNT(deals, qty)", "COUNT_DISTINCT(label, qty)", "ROUND(label, 1)", "ABS(prices)"} {
		raw := json.RawMessage(fmt.Sprintf(`{"expr":%q,"op":"eq","value":1}`, expr))
		n, err := Parse(raw, "")
		if err != nil {
			t.Fatal(expr, err)
		}
		if _, err := Evaluate(n, resolve); !errors.Is(err, records.ErrInvalid) {
			t.Error(expr, err)
		}
	}
}

func TestRejectMalformedNumericCalls(t *testing.T) {
	for _, expr := range []string{
		"ROUND(1,4294967297)",
		"SUM()", "SUM(1,)", "SUM(,1)", "SUM(1 2)", "SUM(1", "SUM(1))", "ABS(1,2)", "ROUND(1,-1)", "ROUND(2,25)", "ROUND(x,2.1)", "ROUND(x,y)", "ROUND(2,1+1)", "ROUND(1,2,3)", "SUM(" + strings.Repeat("x,", 16) + "x)", strings.Repeat("ABS(", 10) + "x" + strings.Repeat(")", 10),
	} {
		raw := json.RawMessage(fmt.Sprintf(`{"expr":%q,"op":"eq","value":1}`, expr))
		if _, err := Parse(raw, ""); !errors.Is(err, records.ErrInvalid) {
			t.Error("accepted", expr, err)
		}
	}
}
