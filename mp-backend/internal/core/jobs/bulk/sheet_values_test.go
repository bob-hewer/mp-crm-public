package bulk

import (
	"encoding/json"
	"testing"
	"time"

	"mpcrm/internal/core/records"
)

func TestSheetDateConversion(t *testing.T) {
	zone, err := time.LoadLocation("Europe/Berlin")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ raw, want string }{
		{"16.09.2026 10:30", "2026-09-16T08:30:00Z"},
		{"2026-10-25T02:30:00+01:00", "2026-10-25T01:30:00Z"},
		{"2026-10-25T02:30:00", ""},
		{"2026-03-29T02:30:00", ""},
		{"2026-09-16T00:00:00.1234567Z", ""},
		{"2026-02-31", ""},
	} {
		got, ok := sheetDate(tc.raw, "datetime", zone, false, false)
		if ok != (tc.want != "") || got != tc.want {
			t.Errorf("%q => %q ok %v", tc.raw, got, ok)
		}
	}
	if got, ok := sheetDate("45658", "date", zone, true, false); !ok || got != "2025-01-01" {
		t.Fatal(got, ok)
	}
}

func TestSheetAppliesLegacyCellShapesWithoutNumericRounding(t *testing.T) {
	f := records.FieldDescription{Type: "currency", Settings: map[string]json.RawMessage{"currency": json.RawMessage(`"RUB"`)}, Attributes: []records.AttributeDescription{{Key: "totalValue", Role: "value", Kind: "decimal"}, {Key: "totalCurrency", Role: "currency", Kind: "text"}}}
	input := SheetInput{Format: "csv", Legacy: true}
	values := map[string]any{}
	if code := input.putScalar(values, "total", f, "'-9007199254740991.1200", time.UTC); code != "" || values["totalValue"] != "-9007199254740991.1200" || values["totalCurrency"] != "RUB" {
		t.Fatal(code, values)
	}
	f = records.FieldDescription{Type: "multi_phone", Multiple: true}
	if code := input.putScalar(values, "phones", f, `["+79991234567", "+77771234567"]`, time.UTC); code != "" || len(values["phones"].([]any)) != 2 {
		t.Fatal(code, values)
	}
	f = records.FieldDescription{Type: "short_text", Attributes: []records.AttributeDescription{{Key: "title", Kind: "text"}}}
	if code := input.putScalar(values, "title", f, "'+123", time.UTC); code != "" || values["title"] != "'+123" {
		t.Fatal(code, values)
	}
}

func TestSheetOptionsRejectAmbiguousInput(t *testing.T) {
	for _, raw := range []string{
		`{"object":"Note","format":"csv","mapping":[{"field":"name"}]}`,
		`{"object":"Note","format":"xlsx","mapping":[{"column":0,"field":"x"},{"column":0,"field":"y"}]}`,
		`{"object":"Note","format":"xlsx","mapping":[{"column":1,"field":"x"},{"column":0,"field":"x"}]}`,
		`{"object":"Note","format":"xlsx","mapping":[{"column":1,"field":"x","extra":false}]}`,
		`{"object":"Note","format":"csv","skipAutomations":false,"skipAutomations":true}`,
		`{"object":"Note","format":"csv","SkipAutomations":true}`,
		`{"object":"Note","format":"csv","batchSize":201}`,
		`{"object":"Note","format":"csv","timeZone":"no/zone"}`,
	} {
		if _, err := ParseSheetInput([]byte(raw)); err == nil {
			t.Error("accepted", raw)
		}
	}
}

func TestSheetLegacyRichTextUsesDocumentEnvelope(t *testing.T) {
	f := records.FieldDescription{Type: "rich_text", Attributes: []records.AttributeDescription{{Key: "body", Kind: "json"}}}
	input := SheetInput{Format: "xlsx", Legacy: true}
	dst := map[string]any{}
	raw := `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"old"}]}]}`
	if err := input.putScalar(dst, "body", f, raw, time.UTC); err != "" {
		t.Fatal(err)
	}
	if obj, _ := dst["body"].(map[string]any); obj["schemaVersion"] == nil || obj["doc"] == nil {
		t.Fatal(dst)
	}
}
