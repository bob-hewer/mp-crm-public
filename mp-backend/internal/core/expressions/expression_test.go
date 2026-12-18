package expressions

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
)

func TestSharedTreeAndPaths(t *testing.T) {
	raw := json.RawMessage(`{"op":"or","args":[{"field":"name","op":"contains","value":"1%_кое"},{"op":"and","args":[{"field":"company.region.code","op":"eq","value":{"field":"assigned.code"}},{"op":"not","args":[{"op":"isNull","field":"phone"}]}]}]}`)
	jsonRoot, err := Parse(raw, "")
	if err != nil {
		t.Fatal(err)
	}
	textRoot, err := Parse(nil, `name contains "1%_кое" or company.region.code = assigned.code and not phone isNull`)
	if err != nil || !reflect.DeepEqual(jsonRoot, textRoot) {
		t.Fatal(textRoot, err)
	}
	leaf := textRoot.Args[1].Args[0]
	if leaf.Reference != "assigned.code" || leaf.Value != nil || leaf.Field != "company.region.code" {
		t.Fatal(leaf)
	}
	if n, err := Parse(nil, ""); err != nil || n != nil {
		t.Fatal(n, err)
	}
}

func TestRejectInvalidCondition(t *testing.T) {
	for _, raw := range []string{
		`{"field":"name","op":"eq","value":{"field":"name","other":1}}`,
		`{"field":"name","op":"eq","value":{"field":"a.b.c.d"}}`,
		`{"field":"name","op":"eq","value":null}`,
		`{"field":"name","op":"isNull","value":null}`,
		`{"op":"and","args":[]}`,
		`{"op":"not","args":[{"op":"isNull","field":"a"},{"op":"isNull","field":"b"}]}`,
		`{"field":"a","field":"b","op":"isNull"}`,
		`{"field":"a","op":"unknown","value":true}`,
	} {
		if _, err := Parse(json.RawMessage(raw), ""); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %q", raw)
		}
	}
	for _, s := range []string{"a = null", "a = 1..3", "a = 1#", "a = .b", "a = a..b", "a = b.c.d.e", "a.b.c.d = 1", "a has b", "a = 1 or", "(a = 1", "a = 1)", strings.Repeat("not ", 10) + "a = 0", strings.Repeat("a = 1 or ", 63) + "a = 1", strings.Repeat(" ", 16<<10) + "a = 1"} {
		if _, err := Parse(nil, s); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %.80q", s)
		}
	}
}

func TestEvaluateCondition(t *testing.T) {
	values := map[string]Value{
		"name":           {Kind: "text", Data: "Район_%"},
		"amount":         {Kind: "decimal", Data: "123456789012345.000000000000001"},
		"company.amount": {Kind: "decimal", Data: "123456789012345.000000000000002"},
		"start":          {Kind: "datetime", Data: "2026-01-02T03:04:05.001+03:00"},
		"active":         {Kind: "boolean", Data: true},
		"empty":          {Kind: "integer"},
		"other":          {Kind: "integer"},
		"hidden":         {Kind: "integer", Inaccessible: true},
		"tags":           {Kind: "relation", Data: []string{"16cfba19-13f1-4524-9264-0b79d2694e55"}},
		"children":       {Kind: "relation", Data: []string{}},
		"labels":         {Kind: "text[]", Data: []any{}},
		"blank":          {Kind: "text[]", Data: []any{nil}},
		"secret":         {Kind: "relation", Inaccessible: true},
	}
	resolve := func(path string) (Value, error) {
		v, ok := values[path]
		if !ok {
			return Value{}, records.ErrInvalid
		}
		return v, nil
	}
	for _, tc := range []struct {
		text string
		want Truth
	}{
		{`name contains "ЙОН_%" and name startsWith "ра"`, True},
		{`amount < company.amount`, True},
		{`amount > 123456789012345.0000000000000009`, True},
		{`start = "2026-01-02T00:04:05.001Z"`, True},
		{`start < "2026-01-02T00:04:05.002Z"`, True},
		{`active = true and empty isNull`, True},
		{`empty = other`, True}, {`empty != 1`, True}, {`empty > 0`, False},
		{`not (hidden isNull or hidden = 1)`, Unknown},
		{`hidden isNull or active = true`, True},
		{`hidden != 3 and active = false`, False},
		{`active = true or missing = 1`, True},
		{`tags has "16cfba19-13f1-4524-9264-0b79d2694e55"`, True},
		{`not tags isNull and children isNull and labels isNull`, True},
		{`blank isNull`, False},
		{`not secret isNull`, Unknown},
	} {
		n, err := Parse(nil, tc.text)
		if err != nil {
			t.Fatal(tc.text, err)
		}
		if got, err := Evaluate(n, resolve); err != nil || got != tc.want {
			t.Errorf("%s got %v, %v want %v", tc.text, got, err, tc.want)
		}
	}
	for _, s := range []string{`active > false`, `active = amount`, `empty = 1.2`, `name = 1`, `empty = 9007199254740992`, `empty = "2"`, `start = "yesterday"`, `tags has "bad"`} {
		n, err := Parse(nil, s)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := Evaluate(n, resolve); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %q", s)
		}
	}
}
