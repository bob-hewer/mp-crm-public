package records

import (
	"encoding/json"
	"errors"
	"math"
	"reflect"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func valueCatalog(t *testing.T) *metadata.Catalog {
	t.Helper()
	c, e := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Invoice.json": {Data: []byte(`{"fields":{"amount":{"type":"currency","settings":{"min":"-1.10","max":"100.50","precision":2}},"count":{"type":"integer"},"quantity":{"type":"integer","settings":{"min":0,"max":99}},"title":{"type":"short_text","settings":{"minLength":2,"maxLength":4}},"choices":{"type":"multi_enum","settings":{"options":["new",{"key":"old","label":"Old","active":false}],"allowCustomOptions":true,"maxItems":3}},"state":{"type":"enum","settings":{"options":["yes","no","inProgress","InProgress","IN_PROGRESS","in-progress","in_progress"]}}}}`)}})
	if e != nil {
		t.Fatal(e)
	}
	return c
}
func TestLogicalValuesAndAddressedValidation(t *testing.T) {
	c := valueCatalog(t)
	r := Ref{"Invoice", firstID}
	p := access.Principal{SubjectID: firstID}
	in, err := DecodeValuesFor(c, p, r, map[string]any{"amountValue": "100.50", "amountCurrency": "EUR", "title": "ёж", "choices": []any{"custom"}}, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"inProgress", "InProgress", "IN_PROGRESS", "in-progress", "in_progress"} {
		values, err := DecodeValuesFor(c, p, r, map[string]any{"state": key, "choices": []any{key}}, false)
		if err != nil || values.Columns["state"] != key {
			t.Fatal("option key must round-trip exactly", key, err)
		}
	}
	v := in.Values["amount"]
	if v.Type() != "currency" || !reflect.DeepEqual(v.Items(), []Item{{"value": "100.50", "currency": "EUR"}}) {
		t.Fatal(v)
	}
	v.Items()[0]["value"] = "0"
	if v.Items()[0]["value"] != "100.50" {
		t.Fatal("value alias")
	}
	_, err = DecodeValuesFor(c, p, r, map[string]any{"amountValue": "100.51", "amountCurrency": "EUR", "title": "я", "choices": []any{"new", "old"}, "state": "unknown", "quantity": -1}, false)
	issues := ValidationIssues(err)
	if !errors.Is(err, ErrInvalid) || len(issues) != 5 {
		t.Fatalf("issues %#v err %v", issues, err)
	}
	codes := map[string]string{"amount": "max", "choices": "option_unavailable", "quantity": "min", "state": "unknown_option", "title": "min_length"}
	for _, i := range issues {
		if i.Object != r.Object || i.ID != r.ID || codes[i.Field] != i.Code {
			t.Errorf("issue %#v", i)
		}
		if i.Field == "amount" && (i.Attribute != "amountValue" || i.Params["max"] != "100.50") {
			t.Errorf("amount issue %#v", i)
		}
		if i.Field == "choices" && i.Path != "/choices/1" {
			t.Errorf("choice issue %#v", i)
		}
	}
	for _, x := range []map[string]any{{"amountValue": "0.001", "amountCurrency": "EUR"}, {"choices": []any{"a", "b", "c", "d"}}, {"title": "12345"}, {"choices": []any{"-invalid"}}, {"choices": []any{"1Invalid"}}} {
		if _, err := DecodeValuesFor(c, p, r, x, false); !errors.Is(err, ErrInvalid) {
			t.Error(x, err)
		}
	}
	_, err = DecodeValuesFor(c, p, r, map[string]any{"title": "a", "createdAt": "x"}, false)
	if !errors.Is(err, ErrForbidden) || len(ValidationIssues(err)) != 0 {
		t.Fatal(err)
	}
}

func TestChecklistItems(t *testing.T) {
	catalog, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{"fields":{
			"steps":{"type":"checklist","settings":{"maxItems":3}},
			"mandatory":{"type":"checklist","settings":{"required":true,"minItems":2}},
			"locked":{"type":"checklist","settings":{"editability":"read_only_after_create"}}
		}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	decode := func(value any) (Input, error) {
		return DecodeValuesFor(catalog, access.Principal{SubjectID: firstID}, Ref{"Note", firstID}, map[string]any{"steps": value}, false)
	}
	entry := func(text any, checked any) map[string]any {
		return map[string]any{"text": text, "checked": checked}
	}
	list := []any{entry("Проверить", false), entry("Проверить", true), entry("Проверить", false)}
	input, err := decode(list)
	if err != nil || !reflect.DeepEqual(input.Columns["steps"], list) {
		t.Fatal(input, err)
	}
	for _, empty := range []any{nil, []any{}} {
		input, err := decode(empty)
		if err != nil || !reflect.DeepEqual(input.Columns["steps"], []any{}) {
			t.Fatal(input, err)
		}
	}
	for count, code := range []string{"required", "min_items"} {
		_, err := DecodeValues(catalog, access.Principal{}, "Note", map[string]any{"mandatory": list[:count]}, false)
		if issues := ValidationIssues(err); len(issues) != 1 || issues[0].Code != code {
			t.Errorf("%d items: wanted %s, got %+v", count, code, issues)
		}
	}
	if _, err := DecodeValues(catalog, access.Principal{}, "Note", map[string]any{"locked": list}, false); !errors.Is(err, ErrForbidden) {
		t.Fatal("updated a locked checklist", err)
	}
	for _, tc := range []struct {
		value      any
		code, path string
	}{
		{true, "expected_array", ""},
		{[]any{"plain text"}, "invalid_item", "/steps/0"},
		{[]any{map[string]any{"text": "a"}}, "invalid_item", "/steps/0"},
		{[]any{map[string]any{"text": "a", "checked": true, "other": 1}}, "invalid_item", "/steps/0"},
		{[]any{entry("a", nil)}, "missing_attribute", "/steps/0/checked"},
		{[]any{entry("a", "false")}, "invalid_boolean", "/steps/0/checked"},
		{[]any{entry(2, false)}, "invalid_text", "/steps/0/text"},
		{[]any{list[0], entry(" \t", false)}, "required", "/steps/1/text"},
		{append(list, list[0]), "max_items", ""},
	} {
		_, err := decode(tc.value)
		issues := ValidationIssues(err)
		if !errors.Is(err, ErrInvalid) || len(issues) != 1 || issues[0].Field != "steps" || issues[0].Code != tc.code || issues[0].Path != tc.path {
			t.Errorf("%v: expected %s at %s, got %+v (%v)", tc.value, tc.code, tc.path, issues, err)
		}
	}
}

func TestIntegerBoundaryIsSharedByWritesReadsAndOperations(t *testing.T) {
	c := valueCatalog(t)
	p := access.Principal{}
	pr := NewProjector(c)
	for _, n := range []any{json.Number("9007199254740991"), int64(-9007199254740991), uint64(9007199254740991)} {
		in, e := DecodeValues(c, p, "Invoice", map[string]any{"count": n}, false)
		if e != nil {
			t.Fatal(e)
		}
		if _, ok := in.Columns["count"].(int64); !ok {
			t.Fatalf("noncanonical %T", in.Columns["count"])
		}
		if _, e = pr.Project("Invoice", AuthorizedValues{"count": {{"value": n}}}); e != nil {
			t.Fatal(e)
		}
	}
	for _, n := range []any{json.Number("9007199254740992"), int64(-9007199254740992), uint64(math.MaxUint64), "1", 1.1} {
		if _, e := DecodeValues(c, p, "Invoice", map[string]any{"count": n}, false); !errors.Is(e, ErrInvalid) {
			t.Errorf("accepted %v", n)
		}
		if _, e := pr.Project("Invoice", AuthorizedValues{"count": {{"value": n}}}); e == nil {
			t.Errorf("projected %v", n)
		}
	}
	for _, tc := range []struct {
		op         IntegerOp
		a, b, want int64
		valid      bool
	}{{IntegerAdd, 9007199254740990, 1, 9007199254740991, true}, {IntegerAdd, 9007199254740991, 1, 0, false}, {IntegerSubtract, -9007199254740991, 1, 0, false}, {IntegerMultiply, 9007199254740991, 9007199254740991, 0, false}, {IntegerDivide, 7, 2, 0, false}, {IntegerDivide, 7, 0, 0, false}, {IntegerDivide, -8, 2, -4, true}} {
		got, e := CalculateInteger(tc.op, tc.a, tc.b)
		if (e == nil) != tc.valid || got != tc.want {
			t.Error(tc, got, e)
		}
	}
}

func TestReadValuePreservesHistoricalValuesAndOmission(t *testing.T) {
	c := valueCatalog(t)
	r := Ref{"Invoice", firstID}
	for _, tc := range []struct {
		key     string
		raw     map[string]any
		present bool
	}{{"state", map[string]any{"state": "archived"}, true}, {"title", map[string]any{"title": "x"}, true}, {"amount", map[string]any{"amountValue": "1000.000"}, false}, {"title", nil, false}, {"count", map[string]any{"count": nil}, true}} {
		_, ok, e := ReadFieldValue(c, r.Object, tc.key, tc.raw)
		if e != nil || ok != tc.present {
			t.Fatal(tc, ok, e)
		}
	}
	for _, raw := range []map[string]any{nil, {"name": "old"}} {
		if w := RequiredWarning(c, r, "name", raw); w != nil {
			t.Error(w)
		}
	}
	if w := RequiredWarning(c, r, "name", map[string]any{"name": " "}); w == nil || w.ID != r.ID || w.Code != "required" {
		t.Fatal(w)
	}
	c = testCatalog(t)
	v, ok, e := ReadFieldValue(c, "Ticket", "related", map[string]any{"related": []any{map[string]any{"id": firstID, "parentType": "User", "name": "shown"}}})
	if !ok || e != nil || !reflect.DeepEqual(v.References(), []Ref{{"User", firstID}}) {
		t.Fatal(v, ok, e)
	}
	if _, ok, e := ReadFieldValue(c, "Ticket", "related", map[string]any{"related": []any{map[string]any{"name": "visible only"}}}); ok || e != nil {
		t.Error(ok, e)
	}
}

func TestValueFormatsAndEmptiness(t *testing.T) {
	defs := `{"fields":{"bool":{"type":"boolean","settings":{"nullable":false,"required":true}},"days":{"type":"duration"},"letter":{"type":"email"},"phone":{"type":"phone"},"link":{"type":"url"},"stamp":{"type":"datetime"},"day":{"type":"date"},"doc":{"type":"rich_text","settings":{"required":true}},"documents":{"type":"attachments","settings":{"minItems":1}},"codes":{"type":"multi_enum","settings":{"options":["a","b"]}}}}`
	c, e := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Foo.json": {Data: []byte(defs)}})
	if e != nil {
		t.Fatal(e)
	}
	decode := func(key string, value any) (Input, error) {
		return DecodeValues(c, access.Principal{}, "Foo", map[string]any{key: value}, false)
	}
	valid := []struct {
		k               string
		raw, normalized any
	}{{"days", 0, int64(0)}, {"bool", false, false}, {"letter", " a@EXAMPLE.org ", "a@example.org"}, {"phone", " +79261234567 ", "+79261234567"}, {"link", " https://example.test/a ", "https://example.test/a"}, {"stamp", "2024-01-02T03:04:05.123456+03:00", "2024-01-02T00:04:05.123456Z"}, {"day", "2024-02-29", "2024-02-29"}, {"documents", []any{firstID}, []any{firstID}}, {"codes", []any{"a", "a", "b"}, []any{"a", "b"}}}
	for _, tc := range valid {
		v, e := decode(tc.k, tc.raw)
		if e != nil || !reflect.DeepEqual(v.Columns[tc.k], tc.normalized) {
			t.Errorf("%s got %v, %v", tc.k, v.Columns[tc.k], e)
		}
	}
	for _, tc := range []struct {
		k   string
		raw any
	}{{"days", -1}, {"bool", nil}, {"day", "2025-02-29"}, {"day", "0000-01-01"}, {"stamp", "2024-01-02T03:04:05.1234567Z"}, {"stamp", "2024-01-02T03:04:05+24:00"}, {"phone", "(800) 1234567"}, {"letter", "Test <test@example.test>"}, {"link", "file:///tmp/1"}, {"documents", []any{firstID, firstID}}, {"doc", map[string]any{"a\x00b": "bad"}}, {"doc", map[string]any{"n": json.Number("9007199254740992")}}, {"doc", nil}} {
		if _, e := decode(tc.k, tc.raw); !errors.Is(e, ErrInvalid) {
			t.Errorf("accepted %s %v", tc.k, tc.raw)
		}
	}
}

func TestMixedErrorsNeverExportValidationDetails(t *testing.T) {
	v := &FieldError{Field: "value", Code: "unique", Params: map[string]any{"max": 1}}
	if issues := ValidationIssues(errors.Join(v, ErrForbidden)); issues != nil {
		t.Fatal(issues)
	}
	err := WithRecord(v, Ref{"Foo", firstID})
	issues := ValidationIssues(err)
	if !errors.Is(err, ErrInvalid) || len(issues) != 1 || issues[0].Object != "Foo" || issues[0].ID != firstID || v.ID != "" {
		t.Fatal(err)
	}
	issues[0].Params["max"] = 2
	if v.Params["max"] != 1 {
		t.Fatal("exposed shared parameters")
	}
}

func TestStoredLinksCanOutgrowReplacementLimit(t *testing.T) {
	c := testCatalog(t)
	list := make([]any, maxCollectionItems+1)
	for i := range list {
		list[i] = map[string]any{"id": NewID()}
	}
	raw := map[string]any{"watchers": list}
	if _, err := DecodeValues(c, access.Principal{}, "Ticket", raw, false); !errors.Is(err, ErrInvalid) {
		t.Fatal("oversized replacement accepted", err)
	}
	v, ok, err := ReadFieldValue(c, "Ticket", "watchers", raw)
	if err != nil || !ok || len(v.References()) != len(list) {
		t.Fatal("historical membership truncated or rejected", ok, err)
	}
}

func TestIntegerFormatAndRangeFailuresHaveDistinctCodes(t *testing.T) {
	c := valueCatalog(t)
	for _, tc := range []struct {
		n    any
		code string
	}{{uint64(math.MaxUint64), "integer_range"}, {json.Number("-9007199254740992"), "integer_range"}, {json.Number("9223372036854775808"), "integer_range"}, {json.Number("1.0"), "invalid_integer"}, {"1", "invalid_integer"}} {
		_, e := DecodeValues(c, access.Principal{}, "Invoice", map[string]any{"count": tc.n}, false)
		issues := ValidationIssues(e)
		if len(issues) != 1 || issues[0].Code != tc.code {
			t.Error(tc, issues)
		}
	}
}

func TestSharedOptionsAndContactItems(t *testing.T) {
	const source = `{"kind":"catalog","catalogId":"7fe7314b-e496-45d2-8b2f-b60e445db0d1"}`
	defs := fstest.MapFS{
		"definition/catalogs/7fe7314b-e496-45d2-8b2f-b60e445db0d1.json": {Data: []byte(`{"name":"Channels","options":["direct",{"key":"old","label":"Legacy","active":false}]}`)},
		"definition/objects/Lead.json":                                  {Data: []byte(`{"fields":{"channel":{"type":"enum","settings":{"optionSource":` + source + `}}}}`)},
		"definition/objects/Deal.json":                                  {Data: []byte(`{"fields":{"channels":{"type":"multi_enum","settings":{"optionSource":` + source + `}},"contacts":{"type":"multi_contact"},"office":{"type":"contact"}}}`)},
	}
	c, err := metadata.Load(resources.Factory(), defs)
	if err != nil {
		t.Fatal(err)
	}
	decode := func(object string, v map[string]any) (Input, error) {
		return DecodeValuesFor(c, access.Principal{SubjectID: firstID}, Ref{object, firstID}, v, false)
	}
	if _, err := decode("Lead", map[string]any{"channel": "direct"}); err != nil {
		t.Fatal(err)
	}
	input, err := decode("Deal", map[string]any{"channels": []any{"direct", "direct"}, "contacts": []any{map[string]any{"kind": "email", "value": "a@EXAMPLE.TEST", "label": "Office"}}, "officeKind": "phone", "officeValue": " +12025550129 ", "officeLabel": "Office"})
	if err != nil || len(input.Values["channels"].Items()) != 1 || input.Values["contacts"].Items()[0]["value"] != "a@example.test" || input.Columns["officeValue"] != "+12025550129" {
		t.Fatal(input, err)
	}
	for _, v := range []map[string]any{
		{"channels": []any{"old"}}, {"channels": []any{"missing"}},
		{"contacts": []any{map[string]any{"kind": "phone", "value": "invalid", "label": "mobile"}}},
		{"officeKind": "url", "officeValue": "file:///bad", "officeLabel": "test"},
	} {
		if _, err := decode("Deal", v); !errors.Is(err, ErrInvalid) {
			t.Fatal(v, err)
		}
	}
	delete(defs, "definition/objects/Lead.json")
	if _, err := metadata.Load(resources.Factory(), defs); err != nil {
		t.Fatal("catalog depends on a consumer", err)
	}
	delete(defs, "definition/catalogs/7fe7314b-e496-45d2-8b2f-b60e445db0d1.json")
	if _, err := metadata.Load(resources.Factory(), defs); err == nil {
		t.Fatal("unresolved catalog")
	}
}

func TestRejectedCollectionAndCompoundMembersKeepIndependentAddresses(t *testing.T) {
	_, err := DecodeValuesFor(valueCatalog(t), access.Principal{}, Ref{"Invoice", firstID}, map[string]any{
		"choices":     []any{"old", "new", "old"},
		"amountValue": "100.51", "amountCurrency": "usd",
	}, false)
	issues := ValidationIssues(err)
	if len(issues) != 4 {
		t.Fatalf("want four independent issues, got %+v", issues)
	}
	got := map[string]string{}
	for _, issue := range issues {
		got[issue.Path+issue.Attribute] = issue.Code
	}
	if !reflect.DeepEqual(got, map[string]string{"/choices/0": "option_unavailable", "/choices/2": "option_unavailable", "amountValue": "max", "amountCurrency": "invalid_currency"}) {
		t.Fatal(got)
	}
}
